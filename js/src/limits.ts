/** Limits for connections (SPEC 9.2) and a listening node. */
import { createServer, isIPv4, isIPv6, type Server, type Socket } from "node:net";
import { tokenRefsOf } from "./access.ts";
import { toHex } from "./bytes.ts";
import { audit } from "./audit.ts";
import { alligatorError } from "./errors.ts";
import type { Hello } from "./hello.ts";
import { serveRpc, type RpcConfig, type RpcConn, type Service } from "./rpc.ts";
import { acceptHello, type AcceptOptions } from "./transport.ts";

/** Connection limits of a node (SPEC 9.2); the values are recommendations and configurable. */
export type Limits = {
	/** connections in total */ total: number;
	/** connections per peer ID */ perPeer: number;
	/** connections per IPv4 address or IPv6 /64 */ perIp: number;
	/** concurrently running handshakes */ handshakes: number;
	/** new handshakes per IP and second */ handshakeRate: number;
	/** fetches of the static key per IP and minute (Q9) */ keyFetchesPerIp: number;
};

/** Recommendations from SPEC 9.2. */
export const DEFAULT_LIMITS: Limits = { total: 1024, perPeer: 4, perIp: 16, handshakes: 64, handshakeRate: 10, keyFetchesPerIp: 10 };

/**
 * Counts connections and running handshakes against the limits: in total, per IP, per peer
 * ID and the handshake rate per IP.
 */
export type Gate = {
	limits: Limits;
	total: number;
	handshakes: number;
	perIp: Map<string, number>;
	perPeer: Map<string, number>;
	rate: Map<string, { start: number; n: number }>;
	/** fetches of the static key per IP within the last minute (9.2, Q9) */
	keyFetches: Map<string, number[]>;
	now: () => number;
};

/** Window of `limits.keyFetchesPerIp`: fetches of the static key (4.1) per IP and minute (9.2, PLANUNG Q9). */
export const KEY_FETCH_WINDOW_MS = 60_000;
/** Window of `limits.handshakeRate`: handshakes per IP and second (9.2). */
const HANDSHAKE_RATE_WINDOW_MS = 1000;
/** How often counters per IP that limit nothing any more are removed (14.3, PLANUNG PV19). */
export const COUNTER_SWEEP_MS = 60_000;

/**
 * An admitted connection: its IP key, the peer ID (hex) once known, whether its handshake is
 * still counted, and whether it was released; `releaseConn` frees it.
 */
export type Admission = { ip: string; peer?: string; handshake: boolean; released: boolean };

/** Creates the counters for the limits (default `DEFAULT_LIMITS`). */
export function createGate(limits: Limits = DEFAULT_LIMITS): Gate {
	return { limits, total: 0, handshakes: 0, perIp: new Map(), perPeer: new Map(), rate: new Map(), keyFetches: new Map(), now: Date.now };
}

/** IPv4 address or /64 prefix of an IPv6 address. */
export function ipKey(address: string): string {
	if (address.startsWith("::ffff:") && isIPv4(address.slice(7))) return address.slice(7);
	if (isIPv4(address) || !isIPv6(address)) return address;
	const [head = "", tail = ""] = address.split("::");
	const h = head ? head.split(":") : [];
	const t = tail ? tail.split(":") : [];
	const groups = address.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
	return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

/**
 * Removes the counters per IP that limit nothing any more, because their window is over (14.3):
 * handshakes per second and fetches of the static key. Whoever is limited now stays limited.
 */
export function sweepGate(g: Gate): void {
	const now = g.now();
	for (const [k, w] of g.rate) if (now - w.start >= HANDSHAKE_RATE_WINDOW_MS) g.rate.delete(k);
	for (const [k, ts] of g.keyFetches) if (ts.every((t) => now - t >= KEY_FETCH_WINDOW_MS)) g.keyFetches.delete(k);
}

/**
 * Calls `sweep` once a minute (`COUNTER_SWEEP_MS`), so that no counter keeps an IP address until
 * the restart (14.3). Does not keep the process alive; the returned function stops the timer.
 */
export function startCounterSweep(sweep: () => void): () => void {
	const t = setInterval(sweep, COUNTER_SWEEP_MS);
	t.unref();
	return () => clearInterval(t);
}

/** Sweeps the counters of a listener while it listens. */
export function sweepListener(server: Server, g: Gate): void {
	let stop = () => {};
	server.on("listening", () => {
		stop();
		stop = startCounterSweep(() => sweepGate(g));
	});
	server.on("close", () => stop());
}

const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
function dec(m: Map<string, number>, k: string): void {
	const n = (m.get(k) ?? 0) - 1;
	if (n <= 0) m.delete(k);
	else m.set(k, n);
}

/**
 * Before the handshake: total, per IP, running handshakes, rate per IP. undefined = close
 * immediately. A connection without an address comes over the local transport (11.1): only
 * `total` and `handshakes` apply to it, not the per-IP limits (9.2).
 */
export function admitConn(g: Gate, address: string): Admission | undefined {
	const ip = ipKey(address);
	const l = g.limits;
	if (ip === "") {
		if (g.total >= l.total || g.handshakes >= l.handshakes) return undefined;
		g.total++;
		g.handshakes++;
		return { ip, handshake: true, released: false };
	}
	const now = g.now();
	let w = g.rate.get(ip);
	if (!w || now - w.start >= HANDSHAKE_RATE_WINDOW_MS) {
		if (g.rate.size > 10_000) sweepGate(g);
		w = { start: now, n: 0 };
		g.rate.set(ip, w);
	}
	if (g.total >= l.total || (g.perIp.get(ip) ?? 0) >= l.perIp || g.handshakes >= l.handshakes || w.n >= l.handshakeRate) return undefined;
	w.n++;
	g.total++;
	g.handshakes++;
	inc(g.perIp, ip);
	return { ip, handshake: true, released: false };
}

/** Which limit made `admitConn` reject (for the audit log, 9.3): total, handshakes, ip or rate. */
export function rejectReason(g: Gate, address: string): string {
	const ip = ipKey(address);
	const l = g.limits;
	if (g.total >= l.total) return "total";
	if (g.handshakes >= l.handshakes) return "handshakes";
	if ((g.perIp.get(ip) ?? 0) >= l.perIp) return "ip";
	return "rate";
}

/** After the HELLO: limit per peer ID. false = let the handshake fail silently. */
export function admitPeer(g: Gate, a: Admission, peer: Uint8Array): boolean {
	const k = toHex(peer);
	if ((g.perPeer.get(k) ?? 0) >= g.limits.perPeer) return false;
	inc(g.perPeer, k);
	a.peer = k;
	return true;
}

/**
 * A fetch of the static key (4.1, HELLO_I without `kem-ct-r`): at most `limits.keyFetchesPerIp`
 * (10) per IP and minute, then the connection closes without an answer (9.2, Q9). The local
 * transport does not count.
 */
export function admitKeyFetch(g: Gate, ip: string): boolean {
	if (ip === "") return true;
	const now = g.now();
	const recent = (g.keyFetches.get(ip) ?? []).filter((t) => now - t < KEY_FETCH_WINDOW_MS);
	const ok = recent.length < g.limits.keyFetchesPerIp;
	if (ok) recent.push(now);
	g.keyFetches.set(ip, recent);
	if (g.keyFetches.size > 10_000) sweepGate(g);
	return ok;
}

/**
 * May the node open a connection of its own to `peer`? Own connections count for
 * `connections` and `connectionsPerPeer` like accepted ones (9.2, PLANUNG VM17).
 */
export function ownConnAllowed(g: Gate, peer: Uint8Array): boolean {
	return g.total < g.limits.total && (g.perPeer.get(toHex(peer)) ?? 0) < g.limits.perPeer;
}

/** Counts an own connection; the returned function releases it when it ends. */
export function countOwnConn(g: Gate, peer: Uint8Array): () => void {
	const k = toHex(peer);
	g.total++;
	inc(g.perPeer, k);
	let done = false;
	return () => {
		if (done) return;
		done = true;
		g.total--;
		dec(g.perPeer, k);
	};
}

/** Ends counting the connection as a running handshake; calling it again does nothing. */
export function handshakeDone(g: Gate, a: Admission): void {
	if (!a.handshake) return;
	a.handshake = false;
	g.handshakes--;
}

/** Releases a connection (also after a failed handshake). */
export function releaseConn(g: Gate, a: Admission): void {
	if (a.released) return;
	a.released = true;
	handshakeDone(g, a);
	g.total--;
	if (a.ip !== "") dec(g.perIp, a.ip);
	if (a.peer) dec(g.perPeer, a.peer);
}

/**
 * Configuration of a listening node: handshake options, the own HELLO, the call layer,
 * limits, a callback for each established connection, a hook that takes sockets before the
 * handshake, and shared counters.
 */
export type NodeConfig = {
	accept: AcceptOptions;
	hello?: Omit<Hello, "peerId" | "manifestHash">;
	rpc?: RpcConfig;
	limits?: Limits;
	onConn?: (c: RpcConn) => void;
	/** Takes an accepted connection before the handshake, e.g. for a running hole punch (13.4, P6); true if taken. */
	take?: (socket: Socket) => boolean;
	/** Shared counters of all listeners of a node (TCP and WebSocket, 9.2); default one per server. */
	gate?: Gate;
};

/**
 * After admission: handshake with HELLO, limit per peer, then the call layer; releases the
 * admission when the connection ends. `address` is the IP for the audit log.
 */
export function serveAdmitted(service: Service, cfg: NodeConfig, g: Gate, socket: Socket, a: Admission, address: string, timeoutMs?: number): void {
	const local = { features: 0n, tokenRefs: [], ...cfg.hello, manifestHash: service.manifestHash };
	const log = cfg.rpc?.audit;
	const accept = timeoutMs === undefined ? cfg.accept : { ...cfg.accept, timeoutMs };
	// HELLO_R carries the refs of the own tokens (8.7), as they are now (admin.tokens.put),
	// with tokensFor those for this peer (PLANUNG EL26)
	const own = local.tokenRefs.length > 0 ? local : { ...local, tokenRefs: tokenRefsOf(cfg.rpc?.tokens ?? []) };
	const tokensFor = local.tokenRefs.length > 0 ? undefined : cfg.rpc?.tokensFor;
	acceptHello(socket, accept, own, (h) => {
		if (h.kem && !h.kemStatic && !admitKeyFetch(g, a.ip)) {
			if (log) audit(log, "rejected", { peer: h.peerId!, ip: address, detail: "keyFetch" });
			throw alligatorError("limit", "too many fetches of the static key from this IP");
		}
		if (!admitPeer(g, a, h.peerId!)) {
			if (log) audit(log, "rejected", { peer: h.peerId!, ip: address, detail: "peer" });
			throw alligatorError("limit", "too many connections from this peer");
		}
	}, tokensFor && ((peer) => tokenRefsOf(tokensFor(peer)))).then(
		(sc) => {
			handshakeDone(g, a);
			const c = serveRpc(sc, service, cfg.rpc);
			void c.done.then(() => releaseConn(g, a));
			cfg.onConn?.(c);
		},
		() => releaseConn(g, a),
	);
}

/** Admission before the handshake (9.2); undefined = rejected, logged and closed. */
export function admitOrClose(cfg: NodeConfig, g: Gate, socket: Socket, address: string): Admission | undefined {
	const a = admitConn(g, address);
	if (!a) {
		const log = cfg.rpc?.audit;
		if (log) audit(log, "rejected", { ip: address, detail: rejectReason(g, address) });
		socket.destroy();
	}
	return a;
}

/**
 * Listens, applies the limits from 9.2, exchanges HELLOs and starts the call layer.
 * `server.close()` only stops listening; existing connections are closed by `closeRpc`.
 */
export function serveNode(service: Service, cfg: NodeConfig): Server {
	const g = cfg.gate ?? createGate(cfg.limits ?? DEFAULT_LIMITS);
	const server = createServer((socket: Socket) => {
		if (cfg.take?.(socket)) return;
		const address = socket.remoteAddress ?? "";
		const a = admitOrClose(cfg, g, socket, address);
		if (a) serveAdmitted(service, cfg, g, socket, a, address);
	});
	sweepListener(server, g);
	return server;
}
