/**
 * Port forwarding (SPEC 12.6, PLANUNG PW): programs that do not know Alligator reach a TCP target
 * behind a node. The targets have names in node.json (`"forward": {"ssh": "127.0.0.1:22"}`); a
 * caller only gives a name. One TCP connection is one duplex call of `node.forward.open`; its items
 * are the bytes, an empty one ends one direction (as with the relay, 12.3).
 */
import { connect, isIPv6, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { monotonicNow } from "./clock.ts";
import { KIND } from "./manifest.ts";
import { callError, openStreamName, streamCancel, streamCloseSend, streamEnded, streamRecv, streamResult, streamSend, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { auditConn, rightTo } from "./rpc-access.ts";
import { goesOnUndecided } from "./rpc-rights.ts";

/** Name of the method that opens a target. */
export const FORWARD_OPEN = "node.forward.open";
/** Its default ID (SPEC 7.1). */
export const FORWARD_OPEN_ID = 93;
/** Largest item of the byte stream. */
export const FORWARD_CHUNK = 16 * 1024;
/** Limits and waiting times (SPEC 9.2, 12.6). */
export type ForwardLimits = {
	/** Most connections to one target at the same time; above it `ERROR 429`. */
	open: number;
	/** The target must accept within this time. */
	connectMs: number;
	/** One direction has ended and nothing more comes in the other for this long: the call ends. */
	halfMs: number;
	/** How often the node looks whether roots, group rights or revocations have changed. */
	lookMs: number;
	/** At the latest after this time it asks for the right again without a change. */
	askMs: number;
};
/** The limits of a node. */
export const FORWARD_LIMITS: ForwardLimits = { open: 64, connectMs: 10_000, halfMs: 300_000, lookMs: 2_000, askMs: 10_000 };

const DESCRIBE = {
	desc: "opens a TCP connection to a named target of the node; items are its bytes, an empty one ends one direction (12.6)",
	args: { t: "tuple", elems: [{ t: "str", desc: "name of the target" }] },
	input: { t: "bytes", max: FORWARD_CHUNK },
	item: { t: "bytes" },
	result: { t: "null" },
};

/** Host and port of a checked target (`config-values.ts`), the host without brackets. */
export function forwardTarget(s: string): { host: string; port: number } {
	const at = s.lastIndexOf(":");
	return { host: s.slice(0, at).replace(/^\[|\]$/g, ""), port: Number(s.slice(at + 1)) };
}

/** Opens the TCP connection to a target; not there in time or refused: `503`. */
function dialTarget(target: string, ms: number, signal: AbortSignal): Promise<Socket> {
	const { host, port } = forwardTarget(target);
	return new Promise((resolve, reject) => {
		const s = connect({ host, port, allowHalfOpen: true, noDelay: true, keepAlive: true, keepAliveInitialDelay: 60_000, ...(isIPv6(host) ? { family: 6 } : {}) });
		const end = (): void => {
			clearTimeout(timer);
			signal.removeEventListener("abort", fail);
			s.off("error", fail);
		};
		const fail = (): void => {
			end();
			s.on("error", () => {});
			s.destroy();
			reject(callError(CODE.unreachable, "target not reachable"));
		};
		const timer = setTimeout(fail, ms);
		signal.addEventListener("abort", fail, { once: true });
		s.once("error", fail);
		s.once("connect", () => {
			end();
			resolve(s);
		});
		if (signal.aborted) fail();
	});
}

/**
 * The end of a socket with an error: the program behind it must not take it for a normal one. If it
 * already has the end of this direction, nothing is missing there, and Node cannot reset it any more.
 */
function reset(s: Duplex): void {
	if (s instanceof Socket && !s.destroyed && !s.writableEnded) s.resetAndDestroy();
	else s.destroy();
}

/** The two directions of a call: the next item (`undefined` at the end) and sending one. */
type Items = { next: () => Promise<Value | undefined>; send: (b: Uint8Array) => Promise<void> };
/** What `passBytes` tells about itself: when bytes last moved, and since one direction has ended. */
type Progress = { at: number; half: boolean };

/**
 * Passes the bytes of a socket and the items of a call on, until both directions have ended;
 * `gone` is the error when the connection of the socket breaks.
 */
async function passBytes(c: Items, socket: Duplex, p: Progress, gone: () => Error): Promise<void> {
	const lost = (): never => {
		throw gone();
	};
	const write = (b: Uint8Array) => new Promise<void>((resolve, reject) => socket.write(b, (e) => (e ? reject(e) : resolve())));
	socket.on("error", () => {}); // the reading or writing side reports it
	const up = async (): Promise<void> => {
		for (;;) {
			const v = await c.next();
			if (v === undefined) break;
			if (!(v instanceof Uint8Array)) throw callError(CODE.badRequest, "bytes only");
			if (v.length === 0) break;
			await write(v).catch(lost);
			p.at = monotonicNow();
		}
		// all bytes are written: what goes wrong from here on loses none
		await new Promise<void>((resolve) => socket.end(() => resolve()));
		p.half = true;
	};
	const down = async (): Promise<void> => {
		const chunks = socket.iterator({ destroyOnReturn: false });
		for (;;) {
			const r = await chunks.next().catch(lost);
			if (r.done) break;
			const b = r.value as Buffer;
			for (let i = 0; i < b.length; i += FORWARD_CHUNK) await c.send(new Uint8Array(b.subarray(i, i + FORWARD_CHUNK)));
			p.at = monotonicNow();
		}
		await c.send(new Uint8Array(0));
		p.half = true;
	};
	await Promise.all([up(), down()]);
}

/**
 * `node.forward.open` for a node with `"forward"` in node.json: `targets` from there, already
 * checked. While a connection runs, the node keeps asking whether the caller still has the right.
 */
export function forwardMethods(targets: { [name: string]: string }, own: Partial<ForwardLimits> = {}): ServiceMethod[] {
	const limits = { ...FORWARD_LIMITS, ...own };
	const all = new Map(Object.entries(targets));
	const open = new Map<string, number>();
	const m: ServiceMethod = {
		name: FORWARD_OPEN,
		id: FORWARD_OPEN_ID,
		kind: KIND.duplex,
		describe: DESCRIBE,
		stream: async ({ args, conn }, input, send, signal) => {
			const [name] = args;
			if (args.length !== 1 || typeof name !== "string") throw callError(CODE.badRequest, "one name");
			const target = all.get(name);
			if (target === undefined) throw callError(CODE.notFound, "no such target");
			const n = open.get(name) ?? 0;
			if (n >= limits.open) throw callError(CODE.tooMany, "forwarded connections");
			open.set(name, n + 1);
			let watch: NodeJS.Timeout | undefined;
			let socket: Socket | undefined;
			try {
				const p: Progress = { at: 0, half: false };
				const stopped = new Promise<never>((_, reject) => {
					signal.addEventListener("abort", () => reject(callError(CODE.canceled)), { once: true });
					watch = watchRight(conn, m, args, limits, p, reject);
				});
				stopped.catch(() => {});
				socket = await Promise.race([dialTarget(target, limits.connectMs, signal), stopped]);
				p.at = monotonicNow();
				const it = input[Symbol.asyncIterator]();
				const next = async () => {
					const r = await it.next();
					return r.done ? undefined : r.value;
				};
				await Promise.race([passBytes({ next, send }, socket, p, () => callError(CODE.unreachable, "target connection lost")), stopped]);
				return null;
			} catch (e) {
				if (socket) reset(socket);
				throw e;
			} finally {
				clearInterval(watch);
				socket?.destroy();
				const left = open.get(name)! - 1;
				if (left > 0) open.set(name, left);
				else open.delete(name);
			}
		},
	};
	return [m];
}

/** Ends a running connection when the right is gone (12.6) or a half open one stays silent (9.2). */
function watchRight(conn: RpcConn, m: ServiceMethod, args: Value[], limits: ForwardLimits, p: Progress, stop: (e: Error) => void): NodeJS.Timeout {
	const az = conn.access?.authorizer;
	let version = az?.version;
	let asked = monotonicNow();
	const w = { undecided: 0 };
	const t = setInterval(() => {
		const now = monotonicNow();
		if (p.half && now - p.at >= limits.halfMs) return stop(callError(CODE.timeout, "half open"));
		if (!az || (az.version === version && now - asked < limits.askMs)) return;
		const seen = az.version;
		const right = rightTo(conn, m, args);
		if (goesOnUndecided(w, right)) return;
		version = seen;
		asked = now;
		if (right === "allow") return;
		auditConn(conn, right === "busy" ? "busy" : "forbidden", m.name);
		stop(callError(CODE.forbidden));
	}, limits.lookMs);
	t.unref();
	return t;
}

/**
 * Opens the target `name` of another node and passes the bytes of `socket` there and back until
 * both directions have ended. With an error (of the call or the socket) it resets the socket and
 * rejects. A listener for programs of this computer is `createServer({ allowHalfOpen: true },
 * (s) => forwardTo(conn, "ssh", s))`: who can reach it uses the rights of this node.
 */
export async function forwardTo(conn: RpcConn, name: string, socket: Duplex, signal?: AbortSignal): Promise<void> {
	try {
		const s = await openStreamName(conn, FORWARD_OPEN, [name], signal);
		try {
			const next = async () => {
				const r = await streamRecv(s, signal);
				return r.done ? undefined : r.value;
			};
			await passBytes({ next, send: (b) => streamSend(s, b, signal) }, socket, { at: 0, half: false }, () => callError(CODE.canceled, "connection of the program lost"));
			if (!streamEnded(s)) streamCloseSend(s); // the other side may have been faster
			await streamResult(s, signal);
		} catch (e) {
			streamCancel(s);
			throw e;
		}
	} catch (e) {
		reset(socket);
		throw e;
	}
}
