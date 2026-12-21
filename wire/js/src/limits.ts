/** Grenzen für Verbindungen (SPEC 9.2) und ein lauschender Knoten. */
import { createServer, isIPv4, isIPv6, type Server, type Socket } from "node:net";
import { toHex } from "./bytes.ts";
import { audit } from "./audit.ts";
import { wireError } from "./errors.ts";
import type { Hello } from "./hello.ts";
import { serveRpc, type RpcConfig, type RpcConn, type Service } from "./rpc.ts";
import { acceptHello, type AcceptOptions } from "./transport.ts";

export type Limits = {
	/** Verbindungen insgesamt */ total: number;
	/** Verbindungen pro Peer-ID */ perPeer: number;
	/** Verbindungen pro IPv4-Adresse bzw. IPv6-/64 */ perIp: number;
	/** gleichzeitig laufende Handshakes */ handshakes: number;
	/** neue Handshakes pro IP und Sekunde */ handshakeRate: number;
};

/** Empfehlungen aus SPEC 9.2. */
export const DEFAULT_LIMITS: Limits = { total: 1024, perPeer: 4, perIp: 16, handshakes: 64, handshakeRate: 10 };

export type Gate = {
	limits: Limits;
	total: number;
	handshakes: number;
	perIp: Map<string, number>;
	perPeer: Map<string, number>;
	rate: Map<string, { start: number; n: number }>;
	now: () => number;
};

export type Admission = { ip: string; peer?: string; handshake: boolean; released: boolean };

export function createGate(limits: Limits = DEFAULT_LIMITS): Gate {
	return { limits, total: 0, handshakes: 0, perIp: new Map(), perPeer: new Map(), rate: new Map(), now: Date.now };
}

/** IPv4-Adresse bzw. /64-Präfix einer IPv6-Adresse. */
export function ipKey(address: string): string {
	if (address.startsWith("::ffff:") && isIPv4(address.slice(7))) return address.slice(7);
	if (isIPv4(address) || !isIPv6(address)) return address;
	const [head = "", tail = ""] = address.split("::");
	const h = head ? head.split(":") : [];
	const t = tail ? tail.split(":") : [];
	const groups = address.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
	return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
function dec(m: Map<string, number>, k: string): void {
	const n = (m.get(k) ?? 0) - 1;
	if (n <= 0) m.delete(k);
	else m.set(k, n);
}

/**
 * Vor dem Handshake: insgesamt, pro IP, laufende Handshakes, Rate pro IP. undefined = sofort
 * schließen. Eine Verbindung ohne Adresse kommt über den lokalen Transport (11.1): Für sie
 * gelten nur `total` und `handshakes`, nicht die Grenzen pro IP (9.2).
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
	if (!w || now - w.start >= 1000) {
		if (g.rate.size > 10_000) for (const [k, x] of g.rate) if (now - x.start >= 1000) g.rate.delete(k);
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

/** Welche Grenze `admitConn` greifen ließ (für das Audit-Log, 9.3): total, handshakes, ip oder rate. */
export function rejectReason(g: Gate, address: string): string {
	const ip = ipKey(address);
	const l = g.limits;
	if (g.total >= l.total) return "total";
	if (g.handshakes >= l.handshakes) return "handshakes";
	if ((g.perIp.get(ip) ?? 0) >= l.perIp) return "ip";
	return "rate";
}

/** Nach dem HELLO: Grenze pro Peer-ID. false = Handshake still scheitern lassen. */
export function admitPeer(g: Gate, a: Admission, peer: Uint8Array): boolean {
	const k = toHex(peer);
	if ((g.perPeer.get(k) ?? 0) >= g.limits.perPeer) return false;
	inc(g.perPeer, k);
	a.peer = k;
	return true;
}

export function handshakeDone(g: Gate, a: Admission): void {
	if (!a.handshake) return;
	a.handshake = false;
	g.handshakes--;
}

/** Gibt eine Verbindung frei (auch nach gescheitertem Handshake). */
export function releaseConn(g: Gate, a: Admission): void {
	if (a.released) return;
	a.released = true;
	handshakeDone(g, a);
	g.total--;
	if (a.ip !== "") dec(g.perIp, a.ip);
	if (a.peer) dec(g.perPeer, a.peer);
}

export type NodeConfig = {
	accept: AcceptOptions;
	hello?: Omit<Hello, "peerId" | "manifestHash">;
	rpc?: RpcConfig;
	limits?: Limits;
	onConn?: (c: RpcConn) => void;
};

/**
 * Lauscht, wendet die Grenzen aus 9.2 an, tauscht HELLOs aus und startet die Aufrufschicht.
 * `server.close()` beendet nur das Lauschen; bestehende Verbindungen schließt `closeRpc`.
 */
export function serveNode(service: Service, cfg: NodeConfig): Server {
	const g = createGate(cfg.limits ?? DEFAULT_LIMITS);
	const local = { features: 0n, tokenRefs: [], ...cfg.hello, manifestHash: service.manifestHash };
	const server = createServer((socket: Socket) => {
		const address = socket.remoteAddress ?? "";
		const a = admitConn(g, address);
		const log = cfg.rpc?.audit;
		if (!a) {
			if (log) audit(log, "rejected", { ip: address, detail: rejectReason(g, address) });
			socket.destroy();
			return;
		}
		acceptHello(socket, cfg.accept, local, (h) => {
			if (!admitPeer(g, a, h.peerId!)) {
				if (log) audit(log, "rejected", { peer: h.peerId!, ip: address, detail: "peer" });
				throw wireError("limit", "zu viele Verbindungen dieses Peers");
			}
		}).then(
			(sc) => {
				handshakeDone(g, a);
				const c = serveRpc(sc, service, cfg.rpc);
				void c.done.then(() => releaseConn(g, a));
				cfg.onConn?.(c);
			},
			() => releaseConn(g, a),
		);
	});
	return server;
}
