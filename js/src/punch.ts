/**
 * Hole punching in TS (SPEC 12.4, PLANUNG 67 step 4b.6b, P1–P9 and X1–X7): Node.js cannot
 * listen and dial on one port, so the node punches from an own free port X without a
 * listener (TCP simultaneous open). Before `node.nat.punch` (A) or its answer (B) it learns
 * the public address of X with a probe connection from X to a helper (`node.nat.observed`).
 * A is the Noise initiator on every new connection; B serves its new ones like incoming.
 */
import { connect as netConnect, createServer, type Socket } from "node:net";
import { canonicalIp } from "./audit.ts";
import { tokenRefsOf } from "./access.ts";
import type { TokenBundle } from "./authorizer.ts";
import { CODE } from "./callstate.ts";
import { alligatorError } from "./errors.ts";
import { askObserved } from "./guests.ts";
import { FEATURE_PROBE, type Hello } from "./hello.ts";
import { addrScope } from "./lookup.ts";
import { KIND } from "./manifest.ts";
import { localIps } from "./mdns.ts";
import { dialTarget, ip6Text, multiaddrComponents } from "./multiaddr.ts";
import { socketMultiaddr } from "./nat.ts";
import type { HandshakeConfig } from "./noise.ts";
import { probeConn } from "./pool.ts";
import { isRelayed, relayVia, type RelayVia } from "./relay.ts";
import { callError, closeRpc, GOAWAY, goawayRpc, invokeName, notifyName, serveRpc, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { destroy } from "./secure.ts";
import { connectHelloOnce, type SecureConn } from "./transport.ts";

/** Default IDs (SPEC 7.1). */
export const PUNCH_IDS = { punch: 61, sync: 62 } as const;
/** At most this many candidates per side (P3). */
export const PUNCH_MAX_ADDRS = 8;
/** Deadline for dialing and handshake of one attempt (P5). */
export const PUNCH_TIMEOUT_MS = 5_000;
/** Attempts before staying with the relay (P7). */
export const PUNCH_ATTEMPTS = 3;
/** Per caller and minute, and at the same time in the node (P4). */
export const PUNCH_PER_CALLER = 3;
export const PUNCH_PARALLEL = 4;
/** `node.nat.sync` counts only this long after `node.nat.punch` (P4). */
export const PUNCH_SYNC_WINDOW_MS = 10_000;
/** Deadline for the probe from X (X2). */
export const PUNCH_PROBE_MS = 2_000;
/** What others see of this node is asked again after this time (12.4). */
export const PUNCH_SEEN_FOR_MS = 60_000;
/** A dial refused at once is repeated after this long until the deadline (X4). */
export const PUNCH_RETRY_MS = 200;

type Target = { host: string; port: number };

type Pending = { targets: Target[]; at: number; conn: RpcConn; x: number };

/** What a running node gives the punching; `listen`, `serve` and `adopt` are set once it listens. */
export type PunchCtx = {
	hs: HandshakeConfig;
	/** HELLO of A's new connection (features, token refs, manifest hash). */
	/** The own HELLO and tokens for a connection to `peer` (8.7, PLANUNG EL26). */
	hello: (peer: Uint8Array) => Omit<Hello, "peerId">;
	tokens: (peer: Uint8Array) => TokenBundle[];
	conns: () => RpcConn[];
	listen: Target[];
	/** Public IPs others saw (12.2), and when they were asked. */
	observed: string[];
	observedAt: number;
	/** B: serves a new connection like an incoming one (P6). */
	serve?: (socket: Socket) => void;
	/** A: serves the won connection and tracks it as `out`. */
	adopt?: (sc: SecureConn) => RpcConn;
	calls: Map<string, number[]>;
	pending: Map<string, Pending>;
	running: number;
	waiters: Map<string, (s: Socket) => void>;
};

export function createPunch(o: { hs: HandshakeConfig; hello: (peer: Uint8Array) => Omit<Hello, "peerId">; tokens: (peer: Uint8Array) => TokenBundle[]; conns: () => RpcConn[] }): PunchCtx {
	return { ...o, listen: [], observed: [], observedAt: 0, calls: new Map(), pending: new Map(), running: 0, waiters: new Map() };
}

/**
 * Removes what limits nothing any more (13.3): calls of `node.nat.punch` over a minute old and the
 * candidates of the other side for which `node.nat.sync` comes too late (P4).
 */
export function sweepPunch(p: PunchCtx, now = Date.now()): void {
	for (const [k, ts] of p.calls) {
		const kept = ts.filter((t) => now - t < 60_000);
		if (kept.length) p.calls.set(k, kept);
		else p.calls.delete(k);
	}
	for (const [k, v] of p.pending) if (now - v.at >= PUNCH_SYNC_WINDOW_MS) p.pending.delete(k);
}

const ipOf = (h: string) => canonicalIp(h) ?? h;
const is4 = (h: string) => !ipOf(h).includes(":");
const key = (port: number, t: Target) => `${port} ${ipOf(t.host)} ${t.port}`;
const unspecified = (h: string) => h === "0.0.0.0" || h === "::" || h === "";
const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((r) => {
		if (signal?.aborted) return r(); // e.g. won meanwhile: go on at once
		const t = setTimeout(r, ms);
		signal?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
	});

/** A connection accepted on a listening port that a running attempt waits for (P6); true if taken. */
export function punchTake(p: PunchCtx, socket: Socket): boolean {
	if (socket.localPort === undefined || socket.remoteAddress === undefined || socket.remotePort === undefined) return false;
	const w = p.waiters.get(key(socket.localPort, { host: socket.remoteAddress, port: socket.remotePort }));
	if (!w) return false;
	w(socket);
	return true;
}

function loopbackOnly(listen: Target[]): boolean {
	return listen.length > 0 && listen.every((l) => addrScope(socketMultiaddr(l.host, 1)) === "loopback");
}

/** May the address be dialed or offered (P3). */
function allowed(t: Target, listen: Target[]): boolean {
	const ip = ipOf(t.host);
	if (t.port === 0) return false;
	const scope = addrScope(socketMultiaddr(ip, t.port));
	if (scope === "unspecified" || scope === "multicast") return false;
	if (ip.startsWith("169.254.") || /^fe[89ab]/i.test(ip)) return false;
	return scope !== "loopback" || loopbackOnly(listen);
}

/** The own listening address of the family of `host`. */
const localFor = (listen: Target[], host: string) => listen.find((l) => is4(l.host) === is4(host));

/**
 * The own candidates (X3): public addresses of X, the interfaces with X, then the listening
 * addresses and the observed IPs with the listening ports; at most 8.
 */
export function punchCandidates(listen: Target[], observed: string[], x: number, xPublic: Target[]): Uint8Array[] {
	const out: Target[] = [];
	const add = (t: Target) => {
		if (out.length >= PUNCH_MAX_ADDRS || !allowed(t, listen)) return;
		if (!out.some((y) => ipOf(y.host) === ipOf(t.host) && y.port === t.port)) out.push({ host: ipOf(t.host), port: t.port });
	};
	const ifaces = (l: Target) => (unspecified(l.host) ? localIps(l.host).map((b) => (b.length === 4 ? b.join(".") : ip6Text(b))) : [l.host]).filter((h) => is4(h) === is4(l.host));
	for (const t of xPublic) add(t);
	for (const ip of observed) if (localFor(listen, ip)) add({ host: ip, port: x });
	for (const l of listen) for (const h of ifaces(l)) add({ host: h, port: x });
	for (const l of listen) for (const h of ifaces(l)) add({ host: h, port: l.port });
	for (const ip of observed) for (const l of listen) if (is4(ip) === is4(l.host)) add({ host: ip, port: l.port });
	return out.map((t) => socketMultiaddr(t.host, t.port));
}

/** The candidates of the other side (P3); undefined for a wrong argument. */
export function punchTargets(v: unknown, listen: Target[]): Target[] | undefined {
	if (!Array.isArray(v) || v.length === 0 || v.length > PUNCH_MAX_ADDRS) return undefined;
	const out: Target[] = [];
	for (const x of v) {
		if (!(x instanceof Uint8Array)) return undefined;
		let t: Target;
		try {
			const cs = multiaddrComponents(x);
			if (cs.length !== 2 || cs[1]!.name !== "tcp" || (cs[0]!.name !== "ip4" && cs[0]!.name !== "ip6")) return undefined;
			const a = dialTarget(x).address as Target;
			t = { host: ipOf(a.host), port: a.port };
		} catch {
			return undefined;
		}
		if (allowed(t, listen) && !out.some((y) => y.host === t.host && y.port === t.port)) out.push(t);
	}
	return out;
}

/** A free port for X on the listening host (X1). */
function freePort(host: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.once("error", reject);
		s.listen(0, host, () => {
			const a = s.address();
			s.close(() => (a && typeof a === "object" ? resolve(a.port) : reject(new Error("no port"))));
		});
	});
}

/** A TCP connection from X; resolves when it is open, rejects on error or abort. */
function dialFrom(local: Target, t: Target, signal: AbortSignal): Promise<Socket> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const s = netConnect({ host: t.host, port: t.port, localAddress: local.host, localPort: local.port, noDelay: true, family: is4(t.host) ? 4 : 6 });
		const abort = () => (s.destroy(), reject(signal.reason));
		signal.addEventListener("abort", abort, { once: true });
		s.once("connect", () => {
			signal.removeEventListener("abort", abort);
			s.off("error", fail);
			resolve(s);
		});
		const fail = (e: Error) => {
			signal.removeEventListener("abort", abort);
			s.destroy();
			reject(e);
		};
		s.once("error", fail);
	});
}

/** Dials every target from X until the signal ends; repeats refused dials (X4). */
async function dialAll(x: number, listen: Target[], targets: Target[], signal: AbortSignal, got: (s: Socket) => void): Promise<void> {
	const pairs = targets.flatMap((t) => {
		const l = localFor(listen, t.host);
		return l ? [{ local: { host: unspecified(l.host) ? (is4(t.host) ? "0.0.0.0" : "::") : l.host, port: x }, t }] : [];
	});
	const one = async (p: (typeof pairs)[number]) => {
		while (!signal.aborted) {
			const t0 = Date.now();
			try {
				return got(await dialFrom(p.local, p.t, signal));
			} catch {
				await sleep(Math.max(0, PUNCH_RETRY_MS - (Date.now() - t0)), signal);
			}
		}
	};
	if (process.platform !== "win32") {
		await Promise.all(pairs.map(one));
		return;
	}
	// Windows: one connection per port at a time, public targets first (X4)
	pairs.sort((a, b) => Number(addrScope(socketMultiaddr(b.t.host, 1)) === "public") - Number(addrScope(socketMultiaddr(a.t.host, 1)) === "public"));
	while (!signal.aborted) {
		for (const p of pairs) {
			if (signal.aborted) return;
			const each = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
			try {
				return got(await dialFrom(p.local, p.t, each));
			} catch {
				// next one
			}
		}
		await sleep(PUNCH_RETRY_MS, signal);
	}
}

/**
 * The public address of X (X2): a probe connection from X to the relay of `via` or to a peer
 * this node dialed over TCP, `node.nat.observed`, then closed; at most 3 peers, 2 s. It says so
 * in the HELLO, so that it does not take the place of the connection this node uses (5.2).
 */
async function probe(p: PunchCtx, x: number, via: RelayVia | undefined): Promise<Target[]> {
	const helpers: { host: string; port: number; peer: Uint8Array }[] = via ? [{ host: via.host, port: via.port, peer: via.relay }] : [];
	for (const c of p.conns()) {
		const s = c.sc.socket;
		if (c.sc.initiator && c.peer && !isRelayed(s) && s.remoteAddress && s.remotePort) helpers.push({ host: s.remoteAddress, port: s.remotePort, peer: c.peer });
	}
	const deadline = AbortSignal.timeout(PUNCH_PROBE_MS);
	for (const h of helpers.slice(0, 3)) {
		const tokens = p.tokens(h.peer);
		const l = localFor(p.listen, h.host);
		if (!l || deadline.aborted) continue;
		const local = { host: unspecified(l.host) ? (is4(h.host) ? "0.0.0.0" : "::") : l.host, port: x };
		let rpc: RpcConn | undefined;
		try {
			const socket = await dialFrom(local, h, deadline);
			const sc = await connectHelloOnce({ open: () => socket }, { ...p.hs, remote: h.peer }, { features: FEATURE_PROBE, tokenRefs: tokenRefsOf(tokens) }, PUNCH_PROBE_MS, false, deadline);
			rpc = serveRpc(sc, undefined, { tokens });
			const v = await askObserved(rpc, deadline);
			if (v instanceof Uint8Array && addrScope(v) === "public") return [dialTarget(v).address as Target];
		} catch {
			// the next helper
		} finally {
			if (rpc) closeRpc(rpc);
		}
	}
	return [];
}

/**
 * The public IPs of this node, out of what each of the peers asked says. The word of a peer that came by itself
 * (`dialed` false) counts only if a second one says the same: else it could name the address of somebody else,
 * whom the other side of a punch would then dial (PLANUNG RL7).
 */
export function seenIps(answers: { ip: string; dialed: boolean }[]): string[] {
	const votes = new Map<string, number>();
	for (const a of answers) votes.set(a.ip, (votes.get(a.ip) ?? 0) + (a.dialed ? 2 : 1));
	return [...votes].filter(([, n]) => n >= 2).map(([ip]) => ip);
}

/** Asks up to 3 peers connected over TCP how they see this node and keeps the public IPs. */
async function refreshObserved(p: PunchCtx, signal?: AbortSignal): Promise<void> {
	const answers: { ip: string; dialed: boolean }[] = [];
	for (const c of p.conns().filter((c) => !isRelayed(c.sc.socket) && c.sc.socket.remoteAddress !== undefined && !probeConn(c)).slice(0, 3)) {
		try {
			const v = await askObserved(c, AbortSignal.any([AbortSignal.timeout(PUNCH_PROBE_MS), ...(signal ? [signal] : [])]));
			if (v instanceof Uint8Array && addrScope(v) === "public") answers.push({ ip: ipOf((dialTarget(v).address as Target).host), dialed: c.sc.initiator });
		} catch {
			// skipped
		}
	}
	const ips = seenIps(answers);
	if (!ips.length) return;
	p.observed = ips;
	p.observedAt = Date.now();
}

/** X and its public addresses, learned before a punch. */
async function prepare(p: PunchCtx, relayed: RpcConn): Promise<{ x: number; own: Uint8Array[] }> {
	// with an IPv6 listening address on ::, so that X is free in both families (PLANUNG J7)
	const x = await freePort(p.listen.some((l) => !is4(l.host)) ? "::" : p.listen[0]!.host);
	const pub = await probe(p, x, relayVia(relayed.sc.socket));
	if (!pub.length && Date.now() - p.observedAt >= PUNCH_SEEN_FOR_MS) await refreshObserved(p);
	return { x, own: punchCandidates(p.listen, p.observed, x, pub) };
}

const describe = {
	"node.nat.punch": {
		desc: "exchanges candidates for a direct connection; only over a relay (12.4)",
		args: { t: "tuple", elems: [{ t: "array", items: { t: "bytes", max: 64 }, max: PUNCH_MAX_ADDRS }] },
		result: { t: "array", items: { t: "bytes" } },
		timeoutS: 10,
	},
	"node.nat.sync": { desc: "both sides dial now (12.4)", args: { t: "tuple", elems: [] } },
};

/** `node.nat.punch` and `node.nat.sync` (P1). */
export function punchMethods(p: PunchCtx): ServiceMethod[] {
	return [
		{
			name: "node.nat.punch",
			id: PUNCH_IDS.punch,
			describe: describe["node.nat.punch"],
			handler: async (call) => {
				if (!isRelayed(call.conn.sc.socket)) throw callError(CODE.forbidden, "only over a relay");
				const targets = call.args.length === 1 ? punchTargets(call.args[0], p.listen) : undefined;
				if (!targets) throw callError(CODE.badRequest, "a list of 1 to 8 ip4/ip6 tcp multiaddrs");
				if (!p.listen.length || !call.peer) throw callError(CODE.notFound, "no hole punching");
				const peer = Buffer.from(call.peer).toString("hex");
				const now = Date.now();
				sweepPunch(p, now);
				const mine = p.calls.get(peer) ?? [];
				if (mine.length >= PUNCH_PER_CALLER || p.running >= PUNCH_PARALLEL) throw callError(CODE.tooMany, "node.nat.punch");
				p.calls.set(peer, [...mine, now]);
				// the probe from X counts too (RL7)
				p.running++;
				const { x, own } = await prepare(p, call.conn).finally(() => p.running--);
				p.pending.set(peer, { targets, at: Date.now(), conn: call.conn, x });
				return own;
			},
		},
		{
			name: "node.nat.sync",
			id: PUNCH_IDS.sync,
			kind: KIND.notify,
			describe: describe["node.nat.sync"],
			handler: async (call) => {
				const peer = call.peer ? Buffer.from(call.peer).toString("hex") : "";
				const v = p.pending.get(peer);
				p.pending.delete(peer);
				if (!v || Date.now() - v.at >= PUNCH_SYNC_WINDOW_MS || v.conn !== call.conn || !p.serve) return null;
				p.running++;
				// B: dial every candidate of A at once from X, serve like an incoming connection (P6)
				const ctl = new AbortController();
				const t = setTimeout(() => ctl.abort(), PUNCH_TIMEOUT_MS);
				try {
					await dialAll(v.x, p.listen, v.targets, ctl.signal, (s) => {
						ctl.abort();
						p.serve!(s);
					});
				} finally {
					clearTimeout(t);
					p.running--;
				}
				return null;
			},
		},
	];
}

/**
 * A tries a direct connection to the peer of `relayed` (P5–P8, X1–X6), at most 3 times. On
 * success it returns the direct connection; the relayed one ends once no call is open on it.
 */
export async function punchConn(p: PunchCtx, relayed: RpcConn, signal?: AbortSignal): Promise<RpcConn> {
	if (!p.listen.length || !p.adopt || !relayed.peer) throw alligatorError("punch", "hole punching not ready");
	const peer = relayed.peer;
	for (let i = 0; i < PUNCH_ATTEMPTS; i++) {
		const { x, own } = await prepare(p, relayed);
		const t0 = Date.now();
		const answer = await invokeName(relayed, "node.nat.punch", [own], signal);
		const rtt = Date.now() - t0;
		const targets = punchTargets(answer, p.listen);
		if (!targets) break;
		const c = await punchOnce(p, relayed, peer, x, targets, rtt, signal);
		if (c) {
			// calls still running over the relay finish first (5.2, 12.4)
			void goawayRpc(relayed, GOAWAY.direct);
			return c;
		}
		signal?.throwIfAborted();
	}
	throw alligatorError("punch", "hole punching failed");
}

async function punchOnce(p: PunchCtx, relayed: RpcConn, peer: Uint8Array, x: number, targets: Target[], rtt: number, signal?: AbortSignal): Promise<RpcConn | undefined> {
	const ctl = new AbortController();
	const all = AbortSignal.any([ctl.signal, AbortSignal.timeout(PUNCH_TIMEOUT_MS), ...(signal ? [signal] : [])]);
	let won: SecureConn | undefined;
	const tries: Promise<void>[] = [];
	const handshake = (s: Socket) => {
		if (won) return void s.destroy();
		tries.push(
			connectHelloOnce({ open: () => s }, { ...p.hs, remote: peer }, p.hello(peer), PUNCH_TIMEOUT_MS, false, all).then(
				(sc) => {
					if (won) return destroy(sc);
					won = sc;
					ctl.abort();
				},
				() => void s.destroy(),
			),
		);
	};
	// connections from B to the own listening ports go to this attempt (P6)
	const keys = targets.flatMap((t) => p.listen.filter((l) => is4(l.host) === is4(t.host)).map((l) => key(l.port, t)));
	for (const k of keys) p.waiters.set(k, handshake);
	try {
		await notifyName(relayed, "node.nat.sync", [], signal);
		await sleep(rtt / 2, all);
		await dialAll(x, p.listen, targets, all, handshake);
		while (!won && tries.length) await tries.shift();
	} catch {
		// no direct connection
	} finally {
		// later connections of B are closed until the deadline (P7)
		const late = (s: Socket) => void s.destroy();
		for (const k of keys) p.waiters.set(k, late);
		setTimeout(() => {
			for (const k of keys) if (p.waiters.get(k) === late) p.waiters.delete(k);
		}, PUNCH_TIMEOUT_MS).unref();
	}
	return won ? p.adopt!(won) : undefined;
}
