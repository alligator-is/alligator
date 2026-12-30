/**
 * Relay (SPEC 12.3, PLANUNG 67 step 4b.3, R1–R9): a node with `"relay": {"serve": true}`
 * connects two peers that cannot reach each other directly. The target holds
 * `node.relay.reserve` open; the caller calls `node.relay.connect`; the target takes the wish
 * with `node.relay.accept`. The relay passes the `bstr` items of both duplex calls on
 * unchanged; inside runs a complete Alligator connection, encrypted end to end.
 *
 * The byte stream over items (R7): chunks of at most 16 KiB, an empty `bstr` ends one
 * direction (like FIN in TCP).
 */
import type { Server, Socket } from "node:net";
import { Duplex } from "node:stream";
import { CODE } from "./callstate.ts";
import { isUint, type Value } from "./cbor.ts";
import type { Hello } from "./hello.ts";
import { createGuestBook, guestAttempt, guestEnterSoon, lateRefusal, openRelayed, RELAY_IDS, RELAY_PEER_LIMITS, watchRelaying, type GuestBook, type GuestLimits, type Relaying } from "./guests.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { KIND } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { callError, closeRpc, openStreamName, streamCancel, streamCloseSend, streamRecv, streamResult, streamSend, type Call, type RpcConn, type ServiceMethod, type Stream } from "./rpc.ts";
import { whileResting } from "./rpc-access.ts";
import { connectHello, type SecureConn } from "./transport.ts";

export { askObserved, GUEST_LIMITS, RELAY_IDS, RELAY_REFUSED, takesGuests, type GuestLimits } from "./guests.ts";
/** Limits of a relay (SPEC 9.2). */
export const RELAY_MAX_RESERVATIONS = 128;
/** Most connections a relay forwards at the same time, without those of guests; above it `ERROR 429`. */
export const RELAY_MAX_CONNECTIONS = RELAY_PEER_LIMITS.total;
/** Wishes that wait for the holder of a reservation; above it the caller gets `ERROR 429` (RL5). */
export const RELAY_WISHES = 16;
/** A holder that takes no wish for this long loses its reservation (RL5). */
export const RELAY_TAKE_MS = 10_000;
/** At most this many relayed connections a node takes from one relay at the same time (RL2, RL4). */
export const RELAY_ACCEPTS = 56;
/** At most this many wishes a node takes from one relay per second; the others wait (RL2). */
export const RELAY_ACCEPT_RATE = 10;
/** Bytes per second and direction of a relayed connection (R6). */
export const RELAY_RATE = 1_000_000;
/** A reservation ends after this long and is renewed (R3). */
export const RELAY_RESERVATION_MS = 3_600_000;
/** The target must accept within this time (R4). */
export const RELAY_ACCEPT_TIMEOUT_MS = 10_000;
/** Largest item of the byte stream (R7). */
export const RELAY_CHUNK = 16 * 1024;

type Pipe = { input: AsyncIterator<Value>; output: (v: Value) => Promise<void> };
/** The accepting side hands its input and output over and waits for the end. */
type Handover = Pipe & { done: (err: unknown) => void };
type Pending = { target: string; take: (h: Handover) => void };
type Reservation = { gen: number; wish: (id: number, from: PeerId) => boolean; end: () => void };

const hex = (p: Uint8Array): string => Buffer.from(p).toString("hex");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** What ends the connection of a guest (RF3): too many bytes or too much time. */
const guestLimit = () => callError(CODE.tooMany, "guest limit");

/**
 * Passes the items of one direction on, at most `RELAY_RATE` bytes per second (R6); `budget`: the bytes a guest
 * has left. Whoever sends nothing saves up one second at most (RL6).
 */
async function pump(from: AsyncIterator<Value>, to: (v: Value) => Promise<void>, budget?: { left: number }): Promise<void> {
	let last = Date.now();
	let credit = RELAY_RATE;
	for (;;) {
		let r: IteratorResult<Value>;
		try {
			r = await from.next();
		} catch {
			throw callError(CODE.unreachable, "relayed connection");
		}
		if (r.done) return;
		if (!(r.value instanceof Uint8Array)) throw callError(CODE.badRequest, "items must be bstr");
		if (budget && (budget.left -= r.value.length) < 0) throw guestLimit();
		const now = Date.now();
		credit = Math.min(RELAY_RATE, credit + ((now - last) * RELAY_RATE) / 1000) - r.value.length;
		last = now;
		// back pressure by reading slower
		if (credit < 0) await sleep((-credit * 1000) / RELAY_RATE);
		try {
			await to(r.value);
		} catch {
			throw callError(CODE.unreachable, "relayed connection");
		}
	}
}

/**
 * Settings of {@link relayMethods}: with `guests` peers without a right may connect too (RF1); limits only for tests.
 * `book` and `peers`: the counters of the guests and of the peers with the right, for a node that removes from them what is
 * over (13.3).
 */
export type RelayOptions = { guests?: boolean; limits?: Partial<GuestLimits>; book?: GuestBook; peers?: GuestBook };

/** `node.relay.reserve`, `node.relay.connect` and `node.relay.accept` (R1) for a node with `"relay": {"serve": true}`. */
export function relayMethods(o: RelayOptions = {}): ServiceMethod[] {
	const book = o.book ?? createGuestBook(o.limits);
	const peers = o.peers ?? createGuestBook(RELAY_PEER_LIMITS);
	const reservations = new Map<string, Reservation>();
	const pending = new Map<number, Pending>();
	let next = 0;
	const reserve = async (c: Call, out: (v: Value) => Promise<void>, signal: AbortSignal): Promise<Value> => {
		if (c.args.length !== 0) throw callError(CODE.badRequest, "no arguments");
		if (!c.peer) throw callError(CODE.badRequest, "no peer");
		const key = hex(c.peer);
		if (!reservations.has(key) && reservations.size >= RELAY_MAX_RESERVATIONS) throw callError(CODE.tooMany, "reservations");
		const queue: Value[] = [];
		let wake = (): void => {};
		let finish = (): void => {};
		const over = new Promise<void>((r) => (finish = r));
		let ended = false;
		const gen = ++next;
		// a new reservation replaces the old one, which ends with DONE
		reservations.get(key)?.end();
		reservations.set(key, {
			gen,
			wish: (id, from) => {
				if (queue.length >= RELAY_WISHES) return false;
				queue.push([id, from]);
				wake();
				return true;
			},
			end: () => {
				ended = true;
				finish();
				wake();
			},
		});
		const timer = setTimeout(() => reservations.get(key)?.gen === gen && reservations.get(key)!.end(), RELAY_RESERVATION_MS);
		const onAbort = (): void => (finish(), wake());
		signal.addEventListener("abort", onAbort);
		// neither the end of the reservation nor its time waits for a holder that takes nothing (RL5)
		const give = async (v: Value): Promise<void> => {
			let late: NodeJS.Timeout | undefined;
			const sent = out(v);
			sent.catch(() => {});
			const tooLate = new Promise<never>((_, reject) => (late = setTimeout(() => reject(callError(CODE.timeout, "wishes not taken")), RELAY_TAKE_MS)));
			try {
				await Promise.race([sent, over, tooLate]);
			} finally {
				clearTimeout(late);
			}
		};
		// the first item confirms the reservation (PLANUNG U2); conn-id 0 is never a wish
		queue.push([0, c.peer]);
		try {
			for (;;) {
				while (queue.length && !ended && !signal.aborted) await give(queue.shift()!);
				if (ended) return null;
				if (signal.aborted) throw callError(CODE.canceled);
				await new Promise<void>((r) => (wake = r));
			}
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			if (reservations.get(key)?.gen === gen) reservations.delete(key);
		}
	};
	const connect = async (c: Call, input: AsyncIterable<Value>, out: (v: Value) => Promise<void>, signal: AbortSignal): Promise<Value> => {
		const [t] = c.args;
		if (c.args.length !== 1 || !(t instanceof Uint8Array)) throw callError(CODE.badRequest, "one peer ID");
		try {
			parsePeerId(t);
		} catch {
			throw callError(CODE.badRequest, "one peer ID");
		}
		if (!c.peer) throw callError(CODE.badRequest, "no peer");
		if (hex(t) === hex(c.peer)) throw callError(CODE.badRequest, "not to oneself");
		// guests have their own places, so they never take one from a peer with the right (RF4);
		// every attempt counts, so that asking who has a reservation is slow (RF8)
		const { guest } = c;
		const [counts, source] = guest === undefined ? [peers, hex(c.peer)] : [book, guest];
		const tooMany = () => callError(CODE.tooMany, guest === undefined ? "relayed connections" : "guests");
		if (!guestAttempt(counts, source, Date.now())) throw tooMany();
		const absent = () => callError(CODE.unreachable, "no reservation");
		if (!reservations.has(hex(t))) throw absent();
		const leave = await guestEnterSoon(counts, source, hex(t), signal);
		if (!leave) throw tooMany();
		const id = ++next;
		let timer: NodeJS.Timeout | undefined;
		try {
			const res = reservations.get(hex(t)); // meanwhile another one, or none
			if (!res) throw absent();
			if (signal.aborted) throw callError(CODE.canceled);
			const h = await new Promise<Handover>((resolve, reject) => {
				pending.set(id, { target: hex(t), take: resolve });
				timer = setTimeout(() => reject(callError(CODE.unreachable, "not accepted")), RELAY_ACCEPT_TIMEOUT_MS);
				signal.addEventListener("abort", () => reject(callError(CODE.canceled)), { once: true });
				if (!res.wish(id, c.peer!)) reject(tooMany());
			});
			clearTimeout(timer);
			// the end of one side ends both (R6)
			const mine = input[Symbol.asyncIterator]();
			const budget = guest === undefined ? undefined : { left: book.limits.bytes };
			const until = new Promise<never>((_, reject) => {
				if (budget) timer = setTimeout(() => reject(guestLimit()), book.limits.ms);
			});
			let err: unknown = undefined;
			try {
				await Promise.race([pump(mine, h.output, budget), pump(h.input, out, budget), until]);
			} catch (e) {
				err = e;
			}
			h.done(err);
			if (err) throw err;
			return null;
		} finally {
			clearTimeout(timer);
			pending.delete(id);
			leave();
		}
	};
	// the admission deadline of a guest rests while its connection runs (8.10)
	const connectAny: typeof connect = (c, input, out, signal) => (c.guest === undefined ? connect(c, input, out, signal) : whileResting(c.conn, RELAY_ACCEPT_TIMEOUT_MS + book.limits.ms, () => connect(c, input, out, signal)));
	const accept = async (c: Call, input: AsyncIterable<Value>, out: (v: Value) => Promise<void>, signal: AbortSignal): Promise<Value> => {
		const [id] = c.args;
		if (c.args.length !== 1 || !isUint(id)) throw callError(CODE.badRequest, "one conn-id");
		const p = pending.get(id);
		// R5: not the own reservation, already taken or unknown: 404 either way
		if (!p || !c.peer || p.target !== hex(c.peer)) throw callError(CODE.notFound, "conn-id");
		pending.delete(id);
		const err = await new Promise<unknown>((resolve) => {
			p.take({ input: input[Symbol.asyncIterator](), output: out, done: resolve });
			signal.addEventListener("abort", () => resolve(callError(CODE.canceled)), { once: true });
		});
		if (err) throw err;
		return null;
	};
	const bytes = { t: "bytes", max: RELAY_CHUNK };
	return [
		{
			name: "node.relay.reserve",
			id: RELAY_IDS.reserve,
			kind: KIND.output,
			describe: { desc: "holds a reservation: every connection wish comes as an item [conn-id, from]; ends after 1 h (12.3)", args: { t: "tuple", elems: [] }, item: { t: "tuple", elems: [{ t: "uint" }, { t: "peer-id" }] }, result: { t: "null" } },
			quiet: true,
			stream: (c, _in, out, signal) => reserve(c, out, signal),
		},
		{
			name: "node.relay.connect",
			id: RELAY_IDS.connect,
			kind: KIND.duplex,
			describe: { desc: "connects to a peer with a reservation; items are the bytes of the inner connection (12.3)", args: { t: "tuple", elems: [{ t: "peer-id" }] }, input: bytes, item: { t: "bytes" }, result: { t: "null" } },
			stream: connectAny,
			...(o.guests ? { guests: true } : {}),
		},
		{
			name: "node.relay.accept",
			id: RELAY_IDS.accept,
			kind: KIND.duplex,
			describe: { desc: "takes a connection wish of the own reservation (12.3)", args: { t: "tuple", elems: [{ t: "uint" }] }, input: bytes, item: { t: "bytes" }, result: { t: "null" } },
			stream: accept,
		},
	];
}

/**
 * A byte stream over the items of an own duplex call (R7), shaped like a socket without
 * address (R8). `opened` is the call, still being opened.
 */
export function relaySocket(opened: Promise<Stream>, onEnd?: () => void, via?: RelayVia, setup = false): Socket {
	let sent = false; // own end sent (empty item)
	let got = false; // end of the other side received
	// anything received; with `setup` (of a connection being set up) `lateRefusal` cancels the call
	// until then, because the reason of the relay may still come (RF6)
	let heard = false;
	let more: (() => void) | undefined;
	const finish = async (): Promise<void> => {
		if (sent && got) {
			try {
				streamCloseSend(await opened);
			} catch {
				// the call has ended already
			}
		}
	};
	const d = new Duplex({
		allowHalfOpen: true,
		read() {
			more?.();
			more = undefined;
		},
		write(chunk: Buffer, _enc, cb) {
			(async () => {
				const s = await opened;
				for (let i = 0; i < chunk.length; i += RELAY_CHUNK) await streamSend(s, new Uint8Array(chunk.subarray(i, i + RELAY_CHUNK)));
			})().then(() => cb(), cb);
		},
		final(cb) {
			(async () => {
				await streamSend(await opened, new Uint8Array(0));
				sent = true;
				await finish();
			})().then(() => cb(), cb);
		},
		destroy(err, cb) {
			// hard end: the relay ends the other side too
			if (!(sent && got) && (heard || !setup)) opened.then(streamCancel, () => {});
			onEnd?.();
			cb(err);
		},
	});
	(async () => {
		const s = await opened;
		for (;;) {
			const r = await streamRecv(s);
			if (r.done) break;
			heard = true;
			if (!(r.value instanceof Uint8Array)) break;
			if (r.value.length === 0) {
				got = true;
				await finish();
				break;
			}
			if (!d.push(Buffer.from(r.value))) await new Promise<void>((resolve) => (more = resolve));
		}
		d.push(null);
	})().catch((e: unknown) => d.destroy(e instanceof Error ? e : new Error(String(e))));
	// no TCP below: delay and keepalive settings mean nothing here; `relayed` marks it (U5)
	Object.assign(d, { setNoDelay: () => d, setKeepAlive: () => d, relayed: true, via });
	return d as unknown as Socket;
}

/**
 * Connects through a relay to `cfg.remote` (which must hold a reservation there) and returns
 * the inner connection after the handshake with HELLOs (R8). Every attempt (pq: fetching the
 * static key) is a new relayed connection.
 */
export async function relayConnect(relay: RpcConn, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, signal?: AbortSignal, via?: RelayVia): Promise<SecureConn> {
	const target = cfg.remote;
	if (!target) throw callError(CODE.badRequest, "no target");
	let last: Relaying = {};
	try {
		return await connectHello({ open: () => relaySocket(watchRelaying((last = {}), openRelayed(relay, target)), undefined, via ?? relayViaOf(relay), true) }, cfg, local, undefined, signal);
	} catch (e) {
		throw (await lateRefusal(relay, last, signal)) ?? e;
	}
}

/** The relay of an own connection to it: TCP address and peer ID (X2), if it has them. */
export function relayViaOf(relay: RpcConn): RelayVia | undefined {
	const sock = relay.sc.socket;
	return relay.peer && sock.remoteAddress && sock.remotePort ? { host: sock.remoteAddress, port: sock.remotePort, relay: relay.peer } : undefined;
}

/**
 * `relayConnect` over an own connection to the relay, which is closed with the inner
 * connection or on failure (PLANUNG U7). If the relay did not connect, the error says why (RF6).
 */
export async function relayConnectOwned(relay: RpcConn, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, signal?: AbortSignal, via?: RelayVia): Promise<SecureConn> {
	const target = cfg.remote;
	if (!target) throw callError(CODE.badRequest, "no target");
	let active = 0;
	let finished = false;
	let last: Relaying = {};
	const release = (): void => {
		active--;
		if (finished && active === 0) closeRpc(relay);
	};
	try {
		const sc = await connectHello(
			{
				open: () => {
					active++;
					let ended = false;
					return relaySocket(
						watchRelaying((last = {}), openRelayed(relay, target)),
						() => {
							if (!ended) (ended = true), release();
						},
						via,
						true,
					);
				},
			},
			cfg,
			local,
			undefined,
			signal,
		);
		finished = true;
		if (active === 0) closeRpc(relay);
		return sc;
	} catch (e) {
		const why = await lateRefusal(relay, last, signal);
		closeRpc(relay);
		throw why ?? e;
	}
}

/** The relay a relayed connection runs over: its TCP address and peer ID (for the probe of 4b.6b, X2). */
export type RelayVia = { host: string; port: number; relay: Uint8Array };

/** The relay of a relayed connection, if known. */
export function relayVia(socket: Socket): RelayVia | undefined {
	return (socket as Socket & { via?: RelayVia }).via;
}

/** Whether a socket is a relayed connection (U5). */
export function isRelayed(socket: Socket): boolean {
	return (socket as Socket & { relayed?: boolean }).relayed === true;
}

/** Per connection to a relay: the running calls of `node.relay.accept` (RL4). */
const accepting = new WeakMap<RpcConn, number>();

/**
 * Holds a reservation at a relay and hands every accepted wish to `server` like an incoming
 * connection without IP (limits, admission, rights; R8). The promise ends with the
 * reservation (after 1 h, replacement or error); 4b.4 renews it.
 */
export async function relayListen(relay: RpcConn, server: Server, signal?: AbortSignal, onReserved?: () => void): Promise<void> {
	const r = await openStreamName(relay, "node.relay.reserve", [], signal);
	r.entry.quiet = true; // like a hold (VM10): nothing goes over an idle connection to the relay
	const second = { start: 0, n: 0 };
	for (;;) {
		const x = await streamRecv(r, signal);
		if (x.done) break;
		if (!Array.isArray(x.value) || x.value.length < 1) continue;
		const id = x.value[0];
		if (isUint(id) && id === 0) {
			onReserved?.();
			continue;
		}
		// a relay that lies gets no more calls and connections than one that does not (RL4)
		const running = accepting.get(relay) ?? 0;
		if (running >= RELAY_ACCEPTS) continue;
		// above the rate the wishes wait, first here and then at the relay (RL2)
		if (Date.now() - second.start >= 1000) Object.assign(second, { start: Date.now(), n: 0 });
		if (++second.n > RELAY_ACCEPT_RATE) {
			await sleep(second.start + 1000 - Date.now());
			Object.assign(second, { start: Date.now(), n: 1 });
		}
		accepting.set(relay, running + 1);
		const s = openStreamName(relay, "node.relay.accept", [x.value[0]!]);
		const via = relayViaOf(relay);
		s.then((opened) => {
			server.emit("connection", Object.assign(relaySocket(s, undefined, via), { relayPeer: relay.peer }));
			return streamResult(opened);
		})
			.catch(() => {})
			.finally(() => accepting.set(relay, accepting.get(relay)! - 1));
	}
	await streamResult(r, signal);
}
