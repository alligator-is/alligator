/**
 * mDNS im LAN mit verdeckter ID (SPEC 2, PLANUNG 4.6), ohne Bibliothek.
 *
 * - Netzschlüssel `k_net` und verdeckte ID `bid` (täglich neu) aus Peer-ID und `appKey`.
 * - Wer sucht, fragt per Multicast (224.0.0.251:5353) von einem beliebigen Port nach dem
 *   SRV-Eintrag `<bid>._alligator._tcp.local` für heute und die beiden Nachbartage.
 * - Wer gesucht wird, antwortet per Unicast an den Absender (wie „legacy unicast“,
 *   RFC 6762 6.7): SRV mit dem TCP-Port und A/AAAA für `<bid>.local`, TTL 10 s.
 * - Danach wählt der Sucher die Adressen mit der Peer-ID (Noise prüft den Schlüssel);
 *   den Adress-Record holt er bei Bedarf über die Verbindung (`$lookup`).
 * - Gleich wie go/mdns.go und rust/src/mdns.rs, geprüft mit vectors/mdns.json.
 */
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { blake2s } from "@noble/hashes/blake2.js";
import { base32Encode, concatBytes } from "./bytes.ts";
import { ip6Bytes } from "./multiaddr.ts";
import type { PeerId } from "./identity.ts";

export const MDNS_GROUP = "224.0.0.251";
export const MDNS_PORT = 5353;
export const MDNS_SERVICE = "_alligator._tcp.local";
/** TTL der Antworten in Sekunden (legacy unicast: höchstens 10). */
export const MDNS_TTL = 10;
/** Größte Nachricht, die gelesen wird (RFC 6762 17). */
export const MDNS_MAX_MESSAGE = 9000;
/** Höchstens so viele Adressen in einer Antwort (wie im Adress-Record, SPEC 2). */
export const MDNS_MAX_ADDRS = 16;
/** Höchstens so viele Antworten pro Sekunde und Responder. */
export const MDNS_REPLIES_PER_S = 20;

export const DNS_TYPE = { a: 1, txt: 16, aaaa: 28, srv: 33, any: 255 } as const;
const CLASS_IN = 1;
const QU = 0x8000;

const enc = new TextEncoder();

/** `k_net = BLAKE2s-256(key = "alligator-wire/2 net", appKey)` (SPEC 2). */
export function netKey(appKey: string): Uint8Array {
	return blake2s(enc.encode(appKey), { key: enc.encode("alligator-wire/2 net") });
}

/** Tag für die verdeckte ID: ganze Tage seit 1970 (UTC). */
export const mdnsDay = (nowMs: number) => Math.floor(nowMs / 86_400_000);

/** `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(Tag)))`. */
export function blindedId(kNet: Uint8Array, peer: PeerId, day: number): string {
	const d = new Uint8Array(4);
	new DataView(d.buffer).setUint32(0, day >>> 0);
	return base32Encode(blake2s(concatBytes(enc.encode("mdns"), peer, d), { key: kNet, dkLen: 16 }));
}

export const mdnsInstance = (bid: string) => `${bid}.${MDNS_SERVICE}`;
export const mdnsHost = (bid: string) => `${bid}.local`;

// ---------- DNS-Nachrichten (RFC 1035), nur was mDNS hier braucht ----------

export type DnsQuestion = { name: string; type: number; cls: number };
export type DnsSrv = { priority: number; weight: number; port: number; target: string };
export type DnsRecord = { name: string; type: number; cls: number; ttl: number; data: Uint8Array; srv?: DnsSrv };
export type DnsMessage = { id: number; flags: number; questions: DnsQuestion[]; answers: DnsRecord[]; authorities: DnsRecord[]; additionals: DnsRecord[] };

/** Namen vergleichen: ASCII ohne Groß-/Kleinschreibung (RFC 1035 2.3.3). */
export const sameName = (a: string, b: string) => a.length === b.length && a.replace(/[A-Z]/g, (c) => c.toLowerCase()) === b.replace(/[A-Z]/g, (c) => c.toLowerCase());

function encodeName(name: string): Uint8Array {
	const out: number[] = [];
	for (const label of name.split(".")) {
		const b = enc.encode(label);
		if (b.length < 1 || b.length > 63) throw new Error(`DNS-Label ungültig: ${name}`);
		out.push(b.length, ...b);
	}
	out.push(0);
	if (out.length > 255) throw new Error(`DNS-Name zu lang: ${name}`);
	return Uint8Array.from(out);
}

const u16 = (n: number) => Uint8Array.of(n >>> 8, n & 255);
const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);

function encodeRecord(r: DnsRecord): Uint8Array {
	const data = r.srv ? concatBytes(u16(r.srv.priority), u16(r.srv.weight), u16(r.srv.port), encodeName(r.srv.target)) : r.data;
	return concatBytes(encodeName(r.name), u16(r.type), u16(r.cls), u32(r.ttl), u16(data.length), data);
}

/** Codiert ohne Namenskompression (immer dieselben Bytes). */
export function encodeDns(m: DnsMessage): Uint8Array {
	return concatBytes(
		u16(m.id),
		u16(m.flags),
		u16(m.questions.length),
		u16(m.answers.length),
		u16(m.authorities.length),
		u16(m.additionals.length),
		...m.questions.map((q) => concatBytes(encodeName(q.name), u16(q.type), u16(q.cls))),
		...[...m.answers, ...m.authorities, ...m.additionals].map(encodeRecord),
	);
}

/** Liest einen Namen ab `off`, auch komprimiert (Zeiger nur rückwärts, RFC 1035 4.1.4). */
function decodeName(b: Uint8Array, off: number): { name: string; next: number } | undefined {
	const labels: string[] = [];
	let pos = off;
	let next = -1;
	let len = 0;
	let limit = off; // Zeiger müssen vor diese Stelle zeigen
	for (;;) {
		if (pos >= b.length) return undefined;
		const n = b[pos]!;
		if (n === 0) {
			if (next < 0) next = pos + 1;
			break;
		}
		if ((n & 0xc0) === 0xc0) {
			if (pos + 1 >= b.length) return undefined;
			const target = ((n & 0x3f) << 8) | b[pos + 1]!;
			if (target >= limit) return undefined;
			if (next < 0) next = pos + 2;
			limit = target;
			pos = target;
			continue;
		}
		if (n & 0xc0 || pos + 1 + n > b.length) return undefined;
		len += n + 1;
		if (len > 254) return undefined;
		labels.push(String.fromCharCode(...b.subarray(pos + 1, pos + 1 + n)));
		pos += 1 + n;
	}
	return { name: labels.join("."), next };
}

/**
 * Liest eine DNS-Nachricht. `undefined` bei jedem Fehler: zu lang, abgeschnitten, Zeiger
 * vorwärts, Label-Typen 0x40/0x80, Rest am Ende, SRV/A/AAAA mit falscher Länge.
 */
export function decodeDns(b: Uint8Array): DnsMessage | undefined {
	if (b.length < 12 || b.length > MDNS_MAX_MESSAGE) return undefined;
	const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
	const counts = [v.getUint16(4), v.getUint16(6), v.getUint16(8), v.getUint16(10)];
	const m: DnsMessage = { id: v.getUint16(0), flags: v.getUint16(2), questions: [], answers: [], authorities: [], additionals: [] };
	let off = 12;
	for (let i = 0; i < counts[0]!; i++) {
		const n = decodeName(b, off);
		if (!n || n.next + 4 > b.length) return undefined;
		m.questions.push({ name: n.name, type: v.getUint16(n.next), cls: v.getUint16(n.next + 2) });
		off = n.next + 4;
	}
	for (const [k, list] of [[1, m.answers], [2, m.authorities], [3, m.additionals]] as const) {
		for (let i = 0; i < counts[k]!; i++) {
			const n = decodeName(b, off);
			if (!n || n.next + 10 > b.length) return undefined;
			const type = v.getUint16(n.next);
			const len = v.getUint16(n.next + 8);
			const start = n.next + 10;
			if (start + len > b.length) return undefined;
			const r: DnsRecord = { name: n.name, type, cls: v.getUint16(n.next + 2), ttl: v.getUint32(n.next + 4), data: b.slice(start, start + len) };
			if (type === DNS_TYPE.a && len !== 4) return undefined;
			if (type === DNS_TYPE.aaaa && len !== 16) return undefined;
			if (type === DNS_TYPE.srv) {
				const t = len >= 7 ? decodeName(b, start + 6) : undefined;
				if (!t || t.next > start + len) return undefined;
				r.srv = { priority: v.getUint16(start), weight: v.getUint16(start + 2), port: v.getUint16(start + 4), target: t.name };
			}
			list.push(r);
			off = start + len;
		}
	}
	return off === b.length ? m : undefined;
}

// ---------- Fragen und Antworten ----------

/** Frage nach `peer`: SRV für heute, gestern und morgen, mit QU-Bit. */
export function mdnsQuery(kNet: Uint8Array, peer: PeerId, day: number, id: number): { bytes: Uint8Array; names: string[] } {
	const names = [day, day - 1, day + 1].map((d) => mdnsInstance(blindedId(kNet, peer, d)));
	const bytes = encodeDns({ id, flags: 0, questions: names.map((name) => ({ name, type: DNS_TYPE.srv, cls: CLASS_IN | QU })), answers: [], authorities: [], additionals: [] });
	return { bytes, names };
}

function isLoopback(ip: Uint8Array): boolean {
	if (ip.length === 4) return ip[0] === 127;
	const mapped = ip.subarray(0, 10).every((x) => x === 0) && ip[10] === 0xff && ip[11] === 0xff;
	if (mapped) return ip[12] === 127;
	return ip.subarray(0, 15).every((x) => x === 0) && ip[15] === 1;
}

/**
 * Adressen für eine Antwort bzw. aus einer Antwort: ohne unspezifizierte, Multicast und
 * IPv6 Link-local (ohne Zone nicht wählbar); Loopback nur, wenn die Frage bzw. Antwort
 * über Loopback kam. Doppelte fallen weg, höchstens 16.
 */
export function mdnsAddrs(ips: Uint8Array[], viaLoopback: boolean): Uint8Array[] {
	const out: Uint8Array[] = [];
	const seen = new Set<string>();
	for (const ip of ips) {
		if (ip.length !== 4 && ip.length !== 16) continue;
		const v4 = ip.length === 4 ? ip : ip.subarray(0, 10).every((x) => x === 0) && ip[10] === 0xff && ip[11] === 0xff ? ip.subarray(12) : undefined;
		if (v4 && (v4[0] === 0 || v4[0]! >= 224)) continue;
		if (!v4 && (ip.every((x) => x === 0) || ip[0] === 0xff || (ip[0] === 0xfe && (ip[1]! & 0xc0) === 0x80))) continue;
		if (isLoopback(ip) && !viaLoopback) continue;
		const k = ip.join(",");
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(ip);
		if (out.length === MDNS_MAX_ADDRS) break;
	}
	return out;
}

/**
 * Antwort auf eine Frage, wenn eine Frage den eigenen Namen (`bid` von heute) mit Typ SRV
 * oder ANY und Klasse IN nennt; sonst `undefined` (auch für Antworten, andere Opcodes,
 * abgeschnittene Nachrichten oder keine Adresse).
 */
export function mdnsReply(query: Uint8Array, bid: string, port: number, ips: Uint8Array[], viaLoopback: boolean): Uint8Array | undefined {
	const q = decodeDns(query);
	if (!q || q.flags & 0xfa00) return undefined; // QR, Opcode, TC
	const name = mdnsInstance(bid);
	const hit = q.questions.find((x) => sameName(x.name, name) && (x.type === DNS_TYPE.srv || x.type === DNS_TYPE.any) && (x.cls & 0x7fff) === CLASS_IN);
	const addrs = mdnsAddrs(ips, viaLoopback);
	if (!hit || addrs.length === 0) return undefined;
	const host = mdnsHost(bid);
	return encodeDns({
		id: q.id,
		flags: 0x8400,
		questions: [{ name, type: hit.type, cls: hit.cls }],
		answers: [{ name, type: DNS_TYPE.srv, cls: CLASS_IN, ttl: MDNS_TTL, data: new Uint8Array(), srv: { priority: 0, weight: 0, port, target: host } }],
		authorities: [],
		additionals: addrs.map((ip) => ({ name: host, type: ip.length === 4 ? DNS_TYPE.a : DNS_TYPE.aaaa, cls: CLASS_IN, ttl: MDNS_TTL, data: ip })),
	});
}

/** Multiaddr `/ip4|ip6/…/tcp/<port>` aus IP-Bytes. */
export const ipTcpMultiaddr = (ip: Uint8Array, port: number) => concatBytes(Uint8Array.of(ip.length === 4 ? 0x04 : 0x29), ip, Uint8Array.of(0x06), u16(port));

/**
 * Adressen aus einer Antwort auf die eigene Frage (gleiche ID, SRV zu einem der gefragten
 * Namen, A/AAAA zum Ziel des SRV): als Multiaddrs, gefiltert wie `mdnsAddrs`.
 * `undefined`, wenn die Nachricht keine passende Antwort ist.
 */
export function mdnsResult(response: Uint8Array, id: number, names: string[], viaLoopback: boolean): Uint8Array[] | undefined {
	const m = decodeDns(response);
	if (!m || (m.flags & 0xf80f) !== 0x8000 || m.id !== id) return undefined; // QR, Opcode 0, RCODE 0
	const srv = m.answers.find((r) => r.srv && (r.cls & 0x7fff) === CLASS_IN && names.some((n) => sameName(n, r.name)))?.srv;
	if (!srv) return undefined;
	const ips = [...m.answers, ...m.additionals].filter((r) => (r.type === DNS_TYPE.a || r.type === DNS_TYPE.aaaa) && (r.cls & 0x7fff) === CLASS_IN && sameName(r.name, srv.target)).map((r) => r.data);
	return mdnsAddrs(ips, viaLoopback).map((ip) => ipTcpMultiaddr(ip, srv.port));
}

// ---------- Netz ----------

/** IP-Bytes aus Text (IPv4 oder IPv6 ohne Zone). */
export function ipBytes(s: string): Uint8Array | undefined {
	if (isIP(s) === 4) return Uint8Array.from(s.split(".").map(Number));
	if (isIP(s) === 6 && !s.includes("%")) return ip6Bytes(s);
	return undefined;
}

/** Eigene IPs zum Ankündigen: die Adresse aus `listen`, bei `0.0.0.0`/`::` alle der Schnittstellen. */
export function localIps(listenHost: string): Uint8Array[] {
	if (listenHost !== "0.0.0.0" && listenHost !== "::" && listenHost !== "") {
		const b = ipBytes(listenHost.replace(/^\[(.*)\]$/, "$1"));
		return b ? [b] : [];
	}
	const out: Uint8Array[] = [];
	for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (!a.scopeid) out.push(ipBytes(a.address)!);
	return out.filter((x) => x);
}

export type MdnsResponder = { port: number; close: () => void };

export type MdnsServeOptions = {
	kNet: Uint8Array;
	peer: PeerId;
	/** TCP-Port im SRV-Eintrag */
	tcpPort: number;
	ips: () => Uint8Array[];
	/** Nur zum Testen: Unicast an dieser Adresse statt Multicast an 5353 */
	bind?: { host: string; port: number };
	now?: () => number;
};

/** Beantwortet Fragen nach der eigenen verdeckten ID (Multicast 224.0.0.251:5353). */
export function serveMdns(o: MdnsServeOptions): Promise<MdnsResponder> {
	const s: Socket = createSocket({ type: "udp4", reuseAddr: true });
	const now = o.now ?? Date.now;
	let window = 0;
	let count = 0;
	s.on("message", (msg: Buffer, from: RemoteInfo) => {
		const sec = Math.floor(now() / 1000);
		if (sec !== window) [window, count] = [sec, 0];
		if (count >= MDNS_REPLIES_PER_S) return;
		const bid = blindedId(o.kNet, o.peer, mdnsDay(now()));
		const r = mdnsReply(new Uint8Array(msg), bid, o.tcpPort, o.ips(), from.address.startsWith("127."));
		if (!r) return;
		count++;
		s.send(r, from.port, from.address);
	});
	s.on("error", () => {});
	return new Promise((resolve, reject) => {
		s.once("error", reject);
		s.bind(o.bind?.port ?? MDNS_PORT, o.bind?.host, () => {
			s.off("error", reject);
			if (!o.bind) {
				s.addMembership(MDNS_GROUP);
				s.setMulticastLoopback(true);
			}
			resolve({ port: s.address().port, close: () => s.close() });
		});
	});
}

export type MdnsFindOptions = {
	kNet: Uint8Array;
	peer: PeerId;
	/** Nur zum Testen: Frage per Unicast an diese Adresse statt an 224.0.0.251:5353 */
	to?: { host: string; port: number };
	timeoutMs?: number;
	now?: () => number;
	signal?: AbortSignal;
};

/**
 * Sucht `peer` im LAN: Frage sofort und nach 1 s noch einmal; die erste Antwort mit
 * Adressen gewinnt. Ohne Antwort bis `timeoutMs` (Standard 3 s): `[]`.
 */
export function findMdns(o: MdnsFindOptions): Promise<Uint8Array[]> {
	const id = Math.floor(Math.random() * 0x10000);
	const { bytes, names } = mdnsQuery(o.kNet, o.peer, mdnsDay((o.now ?? Date.now)()), id);
	const to = o.to ?? { host: MDNS_GROUP, port: MDNS_PORT };
	const loop = to.host.startsWith("127.");
	const s = createSocket("udp4");
	return new Promise((resolve, reject) => {
		const timers: NodeJS.Timeout[] = [];
		const done = (v: Uint8Array[]) => {
			timers.forEach(clearTimeout);
			o.signal?.removeEventListener("abort", abort);
			s.close();
			resolve(v);
		};
		const abort = () => done([]);
		o.signal?.addEventListener("abort", abort, { once: true });
		s.on("message", (msg: Buffer, from: RemoteInfo) => {
			const r = mdnsResult(new Uint8Array(msg), id, names, from.address.startsWith("127."));
			if (r && r.length > 0) done(r);
		});
		s.once("error", (e) => {
			timers.forEach(clearTimeout);
			s.close();
			reject(e);
		});
		s.bind(0, loop ? "127.0.0.1" : undefined, () => {
			const send = () => s.send(bytes, to.port, to.host);
			send();
			timers.push(setTimeout(send, 1000), setTimeout(() => done([]), o.timeoutMs ?? 3000));
		});
	});
}
