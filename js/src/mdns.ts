/**
 * mDNS in the LAN with a blinded ID (SPEC 2, PLANUNG 4.6), without a library.
 *
 * - Network key `k_net` and blinded ID `bid` (new every day) from peer ID and `appKey`.
 * - The searcher asks via multicast (224.0.0.251:5353) from any port for the
 *   SRV record `<bid>._alligator._tcp.local` for today and the two neighbouring days.
 * - The one searched for answers via unicast to the sender (like "legacy unicast",
 *   RFC 6762 6.7): SRV with the TCP port and A/AAAA for `<bid>.local`, TTL 10 s.
 * - Then the searcher dials the addresses with the peer ID (Noise checks the key);
 *   it fetches the address record over the connection when needed (`$lookup`).
 * - Same as go/mdns.go and rust/src/mdns.rs, checked with vectors/mdns.json.
 */
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { blake2s } from "@noble/hashes/blake2.js";
import { base32Encode, concatBytes, equalBytes } from "./bytes.ts";
import { ipScope } from "./lookup.ts";
import { ip6Bytes, multiaddrComponents } from "./multiaddr.ts";
import type { PeerId } from "./identity.ts";

/** IPv4 multicast group of mDNS (RFC 6762). */
export const MDNS_GROUP = "224.0.0.251";
/** UDP port of mDNS. */
export const MDNS_PORT = 5353;
/** Service name of Alligator in mDNS; the instance is `<bid>._alligator._tcp.local`. */
export const MDNS_SERVICE = "_alligator._tcp.local";
/** TTL of the answers in seconds (legacy unicast: at most 10). */
export const MDNS_TTL = 10;
/** Largest message that is read (RFC 6762 17). */
export const MDNS_MAX_MESSAGE = 9000;
/** At most this many addresses in an answer (as in the address record, SPEC 2). */
export const MDNS_MAX_ADDRS = 16;
/** At most this many answers per second and responder. */
export const MDNS_REPLIES_PER_S = 20;
/** Of these at most so many to one IP, so that one that repeats a question does not use up all. */
export const MDNS_REPLIES_PER_IP = 5;
/** A search takes the answers of so many senders. */
export const MDNS_ANSWERS = 4;

/** DNS record types used here (RFC 1035, 2782, 3596): A, TXT, AAAA, SRV and ANY. */
export const DNS_TYPE = { a: 1, txt: 16, aaaa: 28, srv: 33, any: 255 } as const;
const CLASS_IN = 1;
const QU = 0x8000;

const enc = new TextEncoder();

/** `k_net = BLAKE2s-256(key = "alligator/2 net", appKey)` (SPEC 2). */
export function netKey(appKey: string): Uint8Array {
	return blake2s(enc.encode(appKey), { key: enc.encode("alligator/2 net") });
}

/** Day for the blinded ID: whole days since 1970 (UTC). */
export const mdnsDay = (nowMs: number) => Math.floor(nowMs / 86_400_000);

/** `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(day)))`. */
export function blindedId(kNet: Uint8Array, peer: PeerId, day: number): string {
	const d = new Uint8Array(4);
	new DataView(d.buffer).setUint32(0, day >>> 0);
	return base32Encode(blake2s(concatBytes(enc.encode("mdns"), peer, d), { key: kNet, dkLen: 16 }));
}

/** Instance name for a blinded ID: `<bid>._alligator._tcp.local`, the name of the SRV record. */
export const mdnsInstance = (bid: string) => `${bid}.${MDNS_SERVICE}`;
/** Host name for a blinded ID: `<bid>.local`, the target of the SRV record and the name of A/AAAA. */
export const mdnsHost = (bid: string) => `${bid}.local`;

// ---------- DNS messages (RFC 1035), only what mDNS needs here ----------

/** A question of a DNS message: name, type and class (the top bit of `cls` is the QU bit of mDNS). */
export type DnsQuestion = { name: string; type: number; cls: number };
/** Data of an SRV record (RFC 2782): priority, weight, port and target host. */
export type DnsSrv = { priority: number; weight: number; port: number; target: string };
/**
 * A resource record: name, type, class, TTL in seconds and the raw data; for SRV also the
 * parsed fields in `srv`, which are encoded instead of `data`.
 */
export type DnsRecord = { name: string; type: number; cls: number; ttl: number; data: Uint8Array; srv?: DnsSrv };
/** A DNS message (RFC 1035 4.1): ID, flags and the four sections. */
export type DnsMessage = { id: number; flags: number; questions: DnsQuestion[]; answers: DnsRecord[]; authorities: DnsRecord[]; additionals: DnsRecord[] };

/** Compare names: ASCII case-insensitive (RFC 1035 2.3.3). */
export const sameName = (a: string, b: string) => a.length === b.length && a.replace(/[A-Z]/g, (c) => c.toLowerCase()) === b.replace(/[A-Z]/g, (c) => c.toLowerCase());

function encodeName(name: string): Uint8Array {
	const out: number[] = [];
	for (const label of name.split(".")) {
		const b = enc.encode(label);
		if (b.length < 1 || b.length > 63) throw new Error(`invalid DNS label: ${name}`);
		out.push(b.length, ...b);
	}
	out.push(0);
	if (out.length > 255) throw new Error(`DNS name too long: ${name}`);
	return Uint8Array.from(out);
}

const u16 = (n: number) => Uint8Array.of(n >>> 8, n & 255);
const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);

function encodeRecord(r: DnsRecord): Uint8Array {
	const data = r.srv ? concatBytes(u16(r.srv.priority), u16(r.srv.weight), u16(r.srv.port), encodeName(r.srv.target)) : r.data;
	return concatBytes(encodeName(r.name), u16(r.type), u16(r.cls), u32(r.ttl), u16(data.length), data);
}

/** Encodes without name compression (always the same bytes). */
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

/** Reads a name at `off`, also compressed (pointers only backwards, RFC 1035 4.1.4). */
function decodeName(b: Uint8Array, off: number): { name: string; next: number } | undefined {
	const labels: string[] = [];
	let pos = off;
	let next = -1;
	let len = 0;
	let limit = off; // pointers must point before this position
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
 * Reads a DNS message. `undefined` on any error: too long, truncated, forward
 * pointers, label types 0x40/0x80, trailing bytes, SRV/A/AAAA with wrong length.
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

// ---------- Queries and answers ----------

/**
 * The days a query names: today, in the first hour (UTC) also yesterday, in the last one tomorrow, for clocks
 * that differ a little. Not always all three: a listener could follow the same peer from day to day.
 */
export function mdnsDays(nowMs: number): number[] {
	const day = mdnsDay(nowMs);
	const hour = Math.floor(nowMs / 3_600_000) - day * 24;
	return [day, ...(hour === 0 ? [day - 1] : hour === 23 ? [day + 1] : [])];
}

/** Query for `peer`: SRV for each of these days (`mdnsDays`), with QU bit. */
export function mdnsQuery(kNet: Uint8Array, peer: PeerId, days: number[], id: number): { bytes: Uint8Array; names: string[] } {
	const names = days.map((d) => mdnsInstance(blindedId(kNet, peer, d)));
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
 * Addresses for an answer or from an answer: without unspecified, multicast and
 * IPv6 link-local (not dialable without a zone); loopback only if the query or answer
 * came via loopback. Duplicates are dropped, at most 16.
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

/** The same /24 (IPv4) or /64 (IPv6)? */
function sameNet(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && equalBytes(a.subarray(0, a.length === 4 ? 3 : 8), b.subarray(0, a.length === 4 ? 3 : 8));
}

/**
 * Does an IP belong to the LAN: a private address, or one next to an address of this node (`own`)? mDNS
 * is only for the LAN, so nobody outside gets an answer, and an answer names nobody outside.
 */
export function mdnsNear(ip: Uint8Array, own: Uint8Array[]): boolean {
	const scope = ipScope(ip);
	return scope === "lan" || scope === "loopback" || own.some((o) => sameNet(o, ip));
}

/**
 * Answer to a query if a question names our own name (`bid` of today) with type SRV
 * or ANY and class IN; otherwise `undefined` (also for answers, other opcodes,
 * truncated messages or no address).
 */
export function mdnsReply(query: Uint8Array, bid: string, port: number, ips: () => Uint8Array[], viaLoopback: boolean): Uint8Array | undefined {
	const q = decodeDns(query);
	if (!q || q.flags & 0xfa00) return undefined; // QR, Opcode, TC
	const name = mdnsInstance(bid);
	const hit = q.questions.find((x) => sameName(x.name, name) && (x.type === DNS_TYPE.srv || x.type === DNS_TYPE.any) && (x.cls & 0x7fff) === CLASS_IN);
	if (!hit) return undefined;
	const addrs = mdnsAddrs(ips(), viaLoopback);
	if (addrs.length === 0) return undefined;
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

/** Multiaddr `/ip4|ip6/…/tcp/<port>` from IP bytes. */
export const ipTcpMultiaddr = (ip: Uint8Array, port: number) => concatBytes(Uint8Array.of(ip.length === 4 ? 0x04 : 0x29), ip, Uint8Array.of(0x06), u16(port));

/**
 * Addresses from an answer to our own query (same ID, SRV for one of the queried
 * names, A/AAAA for the SRV target): as multiaddrs, filtered like `mdnsAddrs`.
 * `undefined` if the message is not a matching answer.
 */
export function mdnsResult(response: Uint8Array, id: number, names: string[], viaLoopback: boolean): Uint8Array[] | undefined {
	const m = decodeDns(response);
	if (!m || (m.flags & 0xf80f) !== 0x8000 || m.id !== id) return undefined; // QR, Opcode 0, RCODE 0
	const srv = m.answers.find((r) => r.srv && (r.cls & 0x7fff) === CLASS_IN && names.some((n) => sameName(n, r.name)))?.srv;
	if (!srv) return undefined;
	const ips = [...m.answers, ...m.additionals].filter((r) => (r.type === DNS_TYPE.a || r.type === DNS_TYPE.aaaa) && (r.cls & 0x7fff) === CLASS_IN && sameName(r.name, srv.target)).map((r) => r.data);
	return mdnsAddrs(ips, viaLoopback).map((ip) => ipTcpMultiaddr(ip, srv.port));
}

// ---------- Network ----------

/** IP bytes from text (IPv4 or IPv6 without zone). */
export function ipBytes(s: string): Uint8Array | undefined {
	if (isIP(s) === 4) return Uint8Array.from(s.split(".").map(Number));
	if (isIP(s) === 6 && !s.includes("%")) return ip6Bytes(s);
	return undefined;
}

/** Own IPs to announce: the address from `listen`, for `0.0.0.0`/`::` all of the interfaces. */
export function localIps(listenHost: string): Uint8Array[] {
	if (listenHost !== "0.0.0.0" && listenHost !== "::" && listenHost !== "") {
		const b = ipBytes(listenHost.replace(/^\[(.*)\]$/, "$1"));
		return b ? [b] : [];
	}
	const out: Uint8Array[] = [];
	for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (!a.scopeid) out.push(ipBytes(a.address)!);
	return out.filter((x) => x);
}

/** A running mDNS responder: the UDP port it listens on and `close` to stop it. */
export type MdnsResponder = { port: number; close: () => void };

/** Options of `serveMdns`: network key, own peer ID, TCP port and the own IPs to announce. */
export type MdnsServeOptions = {
	/** Keys the node is found under at the moment: one, around a renewal of the `appKey` (2.6) both. */
	kNets: () => Uint8Array[];
	peer: PeerId;
	/** TCP port in the SRV record */
	tcpPort: number;
	ips: () => Uint8Array[];
	/** Testing only: unicast on this address instead of multicast on 5353 */
	bind?: { host: string; port: number };
	now?: () => number;
};

/** Answers queries for our own blinded ID (multicast 224.0.0.251:5353). */
export function serveMdns(o: MdnsServeOptions): Promise<MdnsResponder> {
	const s: Socket = createSocket({ type: "udp4", reuseAddr: true });
	const now = o.now ?? Date.now;
	let window = 0;
	let count = 0;
	const perIp = new Map<string, number>();
	s.on("message", (msg: Buffer, from: RemoteInfo) => {
		const sec = Math.floor(now() / 1000);
		if (sec !== window) {
			[window, count] = [sec, 0];
			perIp.clear();
		}
		const mine = perIp.get(from.address) ?? 0;
		if (count >= MDNS_REPLIES_PER_S || mine >= MDNS_REPLIES_PER_IP) return;
		let r: Uint8Array | undefined;
		for (const kNet of o.kNets()) r ??= mdnsReply(new Uint8Array(msg), blindedId(kNet, o.peer, mdnsDay(now())), o.tcpPort, o.ips, from.address.startsWith("127."));
		const ip = ipBytes(from.address);
		if (!r || !ip || !mdnsNear(ip, localIps(""))) return;
		count++;
		perIp.set(from.address, mine + 1);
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

/** Options of `findMdns`: network key, the peer searched for, timeout (default 3 s) and cancellation. */
export type MdnsFindOptions = {
	kNet: Uint8Array;
	peer: PeerId;
	/** Testing only: query via unicast to this address instead of 224.0.0.251:5353 */
	to?: { host: string; port: number };
	timeoutMs?: number;
	now?: () => number;
	signal?: AbortSignal;
	/** Gets the addresses of each answer at once. */
	found?: (addrs: Uint8Array[]) => void;
};

/**
 * Searches for `peer` in the LAN: query immediately and, without an answer, again after 1 s. Whoever
 * sees the query can answer it, so the first answer does not decide: until `timeoutMs` (default 3 s) it
 * takes one from each of the first 4 senders, and only addresses of the LAN. Returns all of them.
 */
export function findMdns(o: MdnsFindOptions): Promise<Uint8Array[]> {
	const id = Math.floor(Math.random() * 0x10000);
	const { bytes, names } = mdnsQuery(o.kNet, o.peer, mdnsDays((o.now ?? Date.now)()), id);
	const to = o.to ?? { host: MDNS_GROUP, port: MDNS_PORT };
	const loop = to.host.startsWith("127.");
	const s = createSocket("udp4");
	return new Promise((resolve, reject) => {
		const timers: NodeJS.Timeout[] = [];
		const found: Uint8Array[] = [];
		const senders = new Set<string>();
		const done = () => {
			timers.forEach(clearTimeout);
			o.signal?.removeEventListener("abort", done);
			s.close();
			resolve(found);
		};
		o.signal?.addEventListener("abort", done, { once: true });
		s.on("message", (msg: Buffer, from: RemoteInfo) => {
			const r = mdnsResult(new Uint8Array(msg), id, names, from.address.startsWith("127."));
			const who = `${from.address} ${from.port}`;
			if (!r || senders.has(who)) return;
			const own = localIps("");
			const news = r.filter((a) => mdnsNear(multiaddrComponents(a)[0]!.value, own) && !found.some((x) => equalBytes(x, a)));
			if (news.length === 0) return;
			senders.add(who);
			found.push(...news);
			o.found?.(news);
			if (senders.size >= MDNS_ANSWERS) done();
		});
		s.once("error", (e) => {
			timers.forEach(clearTimeout);
			s.close();
			reject(e);
		});
		s.bind(0, loop ? "127.0.0.1" : undefined, () => {
			const send = () => s.send(bytes, to.port, to.host);
			send();
			timers.push(setTimeout(() => senders.size === 0 && send(), 1000), setTimeout(done, o.timeoutMs ?? 3000));
		});
	});
}
