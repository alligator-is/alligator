/**
 * Multiaddr (SPEC 2): binary a sequence of (varint code, value), as text `/name/value/…`.
 * Only the subset from Phase 4, the relay address (SPEC 12.3), WebSocket (SPEC 3.1), the start
 * contacts of the own DHT and `/udp/<port>/quic-v1`, which is read but not dialed; without a
 * third-party library.
 */
import { alligatorError } from "./errors.ts";
import { parsePeerId, parsePeerIdText, peerIdText } from "./identity.ts";
import type { Address } from "./transport.ts";

/**
 * Codes of the multiaddr protocols this library knows, from the multicodec table
 * (`alg-relay` and `alg-dht` from the range for private use, SPEC 2).
 */
export const MA = { ip4: 0x04, tcp: 0x06, ip6: 0x29, dns: 0x35, dns4: 0x36, dns6: 0x37, unix: 0x0190, "alg-relay": 0x300003, tls: 0x01c0, ws: 0x01dd, "http-path": 0x01e1, udp: 0x0111, "alg-dht": 0x300004, "quic-v1": 0x01cd } as const;
/** Name of a known multiaddr protocol, e.g. `ip4` or `tcp`. */
export type MaName = keyof typeof MA;

/** Largest allowed binary multiaddr in bytes. */
export const MAX_MULTIADDR_LEN = 512;
const MAX_DNS_LEN = 253;
const MAX_HTTP_PATH_LEN = 256;
/** Delay between two connection attempts (Happy Eyeballs, SPEC 2). */
export const HAPPY_EYEBALLS_MS = 250;

/** Fixed length of the value in bytes, -1 = with length prefix. */
const SIZE: Record<MaName, number> = { ip4: 4, tcp: 2, ip6: 16, dns: -1, dns4: -1, dns6: -1, unix: -1, "alg-relay": -1, tls: 0, ws: 0, "http-path": -1, udp: 2, "alg-dht": -1, "quic-v1": 0 };
const BY_CODE = new Map<number, MaName>(Object.entries(MA).map(([n, c]) => [c, n as MaName]));

const maError = (m: string) => alligatorError("multiaddr", `invalid multiaddr: ${m}`);

/** A component of a multiaddr: protocol name and the binary value. */
export type MaComponent = { name: MaName; value: Uint8Array };

function readUvarint(b: Uint8Array, at: number): [number, number] {
	let v = 0;
	for (let i = 0; at + i < b.length && i < 9; i++) {
		const x = b[at + i]!;
		v += (x & 0x7f) * 2 ** (7 * i);
		if ((x & 0x80) === 0) {
			if (i > 0 && x === 0) throw maError("varint not minimal");
			return [v, i + 1];
		}
	}
	throw maError("varint truncated");
}

function uvarint(n: number): number[] {
	const out: number[] = [];
	while (n >= 0x80) {
		out.push((n % 0x80) | 0x80);
		n = Math.floor(n / 0x80);
	}
	out.push(n);
	return out;
}

/** Splits and checks a binary multiaddr. */
export function multiaddrComponents(b: Uint8Array): MaComponent[] {
	if (b.length === 0) throw maError("empty");
	if (b.length > MAX_MULTIADDR_LEN) throw maError(`longer than ${MAX_MULTIADDR_LEN} bytes`);
	const out: MaComponent[] = [];
	for (let i = 0; i < b.length; ) {
		const [code, n] = readUvarint(b, i);
		i += n;
		const name = BY_CODE.get(code);
		if (!name) throw maError(`unknown code 0x${code.toString(16)}`);
		let size = SIZE[name];
		if (size < 0) {
			const [l, m] = readUvarint(b, i);
			i += m;
			if (l > b.length - i) throw maError(`${name}: value truncated`);
			size = l;
		} else if (size > b.length - i) throw maError(`${name}: value truncated`);
		const value = b.subarray(i, i + size);
		i += size;
		checkValue(name, value);
		if (out.at(-1)?.name === "unix") throw maError("unix must be last");
		checkOrder(out, name);
		out.push({ name, value });
	}
	if (out.at(-1)!.name === "tls") throw maError("tls only directly before ws");
	return out;
}

/**
 * Checks an address under which a peer names itself, in records, tickets and invitations: a
 * multiaddr without `alg-dht` and with `udp` only directly before `quic-v1`; the others only name
 * start contacts of the DHT.
 */
export function checkPeerAddr(b: Uint8Array): void {
	const names = multiaddrComponents(b).map((c) => c.name);
	names.forEach((name, i) => {
		if (name === "alg-dht" || (name === "udp" && names[i + 1] !== "quic-v1")) throw maError(`${name} is not an address of a peer`);
	});
}

/** Whether a multiaddr names `quic-v1` (SPEC 3.2). This library has no QUIC, but Go and Rust nodes do. */
export const isQuicAddr = (b: Uint8Array): boolean => multiaddrComponents(b).some((c) => c.name === "quic-v1");

/**
 * tls only directly after tcp and before ws, ws only directly after tcp or tls, http-path only
 * directly after ws, each at most once; alg-dht only directly after udp and at the end; quic-v1
 * only directly after udp, and after it at most one alg-relay (SPEC 2).
 */
function checkOrder(before: MaComponent[], name: MaName): void {
	const prev = before.at(-1)?.name;
	if (prev === "tls" && name !== "ws") throw maError("tls only directly before ws");
	if (prev === "alg-dht") throw maError("alg-dht must be last");
	if ((name === "tls" || name === "ws" || name === "http-path") && before.some((c) => c.name === name)) throw maError(`${name} twice`);
	if (name === "tls" && prev !== "tcp") throw maError("tls only directly after tcp");
	if (name === "ws" && prev !== "tcp" && prev !== "tls") throw maError("ws only directly after tcp or tls");
	if (name === "http-path" && prev !== "ws") throw maError("http-path only directly after ws");
	if ((name === "alg-dht" || name === "quic-v1") && prev !== "udp") throw maError(`${name} only directly after udp`);
	if (before.some((c) => c.name === "quic-v1") && !(prev === "quic-v1" && name === "alg-relay")) throw maError("after quic-v1 only alg-relay");
}

/** 1 to 256 bytes of `A–Z a–z 0–9 - . _ ~ /`, no `/` at the start or end, no `//`, no segments `.` and `..` (SPEC 2). */
function isHttpPath(v: Uint8Array): boolean {
	if (v.length === 0 || v.length > MAX_HTTP_PATH_LEN) return false;
	const s = latin(v);
	return /^[A-Za-z0-9._~/-]+$/.test(s) && s.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function checkValue(name: MaName, v: Uint8Array): void {
	switch (name) {
		case "dns":
		case "dns4":
		case "dns6":
			if (!isDnsName(v)) throw maError(`${name}: not a DNS name (labels of letters, digits and -, at most ${MAX_DNS_LEN} characters)`);
			break;
		case "unix": {
			let s: string;
			try {
				s = new TextDecoder("utf-8", { fatal: true }).decode(v);
			} catch {
				throw maError("unix: invalid path");
			}
			if (v.length < 2 || s[0] !== "/" || s.includes("\0")) throw maError("unix: invalid path");
			break;
		}
		case "alg-relay":
		case "alg-dht":
			try {
				parsePeerId(v);
			} catch (e) {
				throw maError(`${name}: ${(e as Error).message}`);
			}
			break;
		case "http-path":
			if (!isHttpPath(v)) throw maError("http-path: invalid path");
	}
}

/** 1 to 253 characters, labels of 1 to 63 characters of letters, digits and `-`, not at the edge (LDH, RFC 1123). */
function isDnsName(v: Uint8Array): boolean {
	if (v.length === 0 || v.length > MAX_DNS_LEN || v.some((c) => c > 0x7e)) return false;
	return latin(v)
		.split(".")
		.every((l) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(l));
}

const latin = (v: Uint8Array) => String.fromCharCode(...v);

/** Canonical text form of a binary multiaddr. */
export function multiaddrText(b: Uint8Array): string {
	let s = "";
	for (const c of multiaddrComponents(b)) {
		s += "/" + c.name;
		switch (c.name) {
			case "ip4":
				s += "/" + c.value.join(".");
				break;
			case "ip6":
				s += "/" + ip6Text(c.value);
				break;
			case "tcp":
			case "udp":
				s += "/" + ((c.value[0]! << 8) | c.value[1]!);
				break;
			case "unix":
				s += new TextDecoder().decode(c.value);
				break;
			case "alg-relay":
			case "alg-dht":
				s += "/" + peerIdText(c.value);
				break;
			case "tls":
			case "ws":
			case "quic-v1":
				break; // no value
			case "http-path":
				s += "/" + latin(c.value).replaceAll("/", "%2F");
				break;
			default:
				s += "/" + latin(c.value);
		}
	}
	return s;
}

/** Reads the text form and returns the binary form. */
export function parseMultiaddr(s: string): Uint8Array {
	if (!s.startsWith("/")) throw maError("must start with /");
	const parts = s.slice(1).split("/");
	const out: number[] = [];
	for (let i = 0; i < parts.length; i++) {
		const name = parts[i]!;
		if (name === "wss") {
			// short form of /tls/ws (SPEC 2)
			out.push(...uvarint(MA.tls), ...uvarint(MA.ws));
			continue;
		}
		if (!Object.hasOwn(MA, name)) throw maError(`unknown protocol ${JSON.stringify(name)}`);
		const n = name as MaName;
		let v: Uint8Array;
		if (SIZE[n] === 0) v = new Uint8Array(0);
		else if (n === "unix") {
			v = new TextEncoder().encode("/" + parts.slice(i + 1).join("/"));
			i = parts.length;
		} else {
			if (i + 1 >= parts.length) throw maError(`${n}: value missing`);
			v = textValue(n, parts[++i]!);
		}
		out.push(...uvarint(MA[n]));
		if (SIZE[n] < 0) out.push(...uvarint(v.length));
		out.push(...v);
	}
	const b = new Uint8Array(out);
	multiaddrComponents(b);
	return b;
}

/** Decimal number without sign and without leading zeros. */
function decimal(s: string, max: number): number | undefined {
	if (!/^(0|[1-9][0-9]{0,4})$/.test(s)) return undefined;
	const n = Number(s);
	return n <= max ? n : undefined;
}

function ip4Bytes(s: string): Uint8Array | undefined {
	const f = s.split(".");
	if (f.length !== 4) return undefined;
	const v = f.map((x) => decimal(x, 255));
	return v.every((x) => x !== undefined) ? new Uint8Array(v as number[]) : undefined;
}

/** IPv6 text to 16 bytes (without zone; IPv4 only in the last 32 bits). */
export function ip6Bytes(s: string): Uint8Array | undefined {
	if (s.includes("%")) return undefined;
	let tail: number[] = [];
	if (s.includes(".")) {
		// IPv4 in the last 32 bits: "…:a.b.c.d"; a preceding "::" stays, a single ":" is dropped
		const colon = s.lastIndexOf(":");
		const v4 = colon < 0 ? undefined : ip4Bytes(s.slice(colon + 1));
		if (!v4) return undefined;
		tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
		s = s.slice(0, colon + 1);
		if (!s.endsWith("::")) s = s.slice(0, -1);
	}
	const groups = (t: string): number[] | undefined => {
		if (t === "") return [];
		const out: number[] = [];
		for (const g of t.split(":")) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
			out.push(parseInt(g, 16));
		}
		return out;
	};
	const halves = s.split("::");
	let words: number[];
	if (halves.length === 1) {
		const g = groups(halves[0]!);
		if (!g) return undefined;
		words = [...g, ...tail];
		if (words.length !== 8) return undefined;
	} else if (halves.length === 2) {
		const a = groups(halves[0]!);
		const b = groups(halves[1]!);
		if (!a || !b) return undefined;
		const fill = 8 - a.length - b.length - tail.length;
		if (fill < 1) return undefined;
		words = [...a, ...Array<number>(fill).fill(0), ...b, ...tail];
	} else return undefined;
	const out = new Uint8Array(16);
	words.forEach((w, i) => {
		out[2 * i] = w >> 8;
		out[2 * i + 1] = w & 0xff;
	});
	return out;
}

/** Canonical IPv6 text (RFC 5952; IPv4-mapped as `::ffff:a.b.c.d`). */
export function ip6Text(v: Uint8Array): string {
	if (v.subarray(0, 10).every((x) => x === 0) && v[10] === 0xff && v[11] === 0xff) return "::ffff:" + v.subarray(12).join(".");
	const w = Array.from({ length: 8 }, (_, i) => (v[2 * i]! << 8) | v[2 * i + 1]!);
	let best = -1;
	let bestLen = 1;
	for (let i = 0; i < 8; ) {
		if (w[i] !== 0) {
			i++;
			continue;
		}
		let j = i;
		while (j < 8 && w[j] === 0) j++;
		if (j - i > bestLen) {
			best = i;
			bestLen = j - i;
		}
		i = j;
	}
	const hex = (a: number[]) => a.map((x) => x.toString(16)).join(":");
	return best < 0 ? hex(w) : hex(w.slice(0, best)) + "::" + hex(w.slice(best + bestLen));
}

function textValue(n: MaName, s: string): Uint8Array {
	switch (n) {
		case "ip4": {
			const v = ip4Bytes(s);
			if (!v) throw maError(`ip4: ${JSON.stringify(s)}`);
			return v;
		}
		case "ip6": {
			const v = ip6Bytes(s);
			if (!v) throw maError(`ip6: ${JSON.stringify(s)}`);
			return v;
		}
		case "tcp":
		case "udp": {
			const p = decimal(s, 65535);
			if (p === undefined) throw maError(`${n}: port ${JSON.stringify(s)}`);
			return new Uint8Array([p >> 8, p & 0xff]);
		}
		case "alg-relay":
		case "alg-dht":
			try {
				return new Uint8Array(parsePeerIdText(s));
			} catch (e) {
				throw maError(`${n}: ${(e as Error).message}`);
			}
		case "http-path": {
			// "/" is written as %2F (also %2f); no other escape
			const v = s.replaceAll("%2F", "/").replaceAll("%2f", "/");
			if (v.includes("%")) throw maError("http-path: only %2F is allowed as escape");
			return new TextEncoder().encode(v);
		}
		default:
			return new TextEncoder().encode(s);
	}
}

/**
 * Where a dialable multiaddr leads: TCP (`tcp4`/`tcp6` for `dns4`/`dns6`, which resolve one
 * family only) with host and port, or `unix` with a path for the local transport.
 */
export type DialTarget = { network: "tcp" | "tcp4" | "tcp6" | "unix"; address: Address };

/**
 * Is this a named pipe of this machine: `\\.\pipe\<name>`? Any other path that begins with two slashes
 * leads to another machine, and Windows signs in there with the account of the user.
 */
export function isPipePath(p: string): boolean {
	return /^\\\\\.\\pipe\\[^\\/]+$/i.test(p);
}

/**
 * How a multiaddr is dialed. In Phase 4 only `<ip4|ip6|dns|dns4|dns6>/tcp` is dialable
 * and `unix` (local transport; `/unix/\\.\pipe\…` is a named pipe on Windows).
 */
export function dialTarget(b: Uint8Array): DialTarget {
	const cs = multiaddrComponents(b);
	if (cs.length === 1 && cs[0]!.name === "unix") {
		let p = new TextDecoder().decode(cs[0]!.value);
		if (p.startsWith("/\\\\")) p = p.slice(1);
		if (/^[\\/]{2}/.test(p) && !isPipePath(p)) throw maError("not dialable");
		return { network: "unix", address: { path: p } };
	}
	if (cs.length !== 2 || cs[1]!.name !== "tcp") throw maError("not dialable");
	const port = (cs[1]!.value[0]! << 8) | cs[1]!.value[1]!;
	const [h] = cs as [MaComponent];
	switch (h.name) {
		case "ip4":
			return { network: "tcp", address: { host: h.value.join("."), port } };
		case "ip6":
			return { network: "tcp", address: { host: ip6Text(h.value), port } };
		case "dns":
			return { network: "tcp", address: { host: latin(h.value), port } };
		case "dns4":
			return { network: "tcp4", address: { host: latin(h.value), port, family: 4 } };
		case "dns6":
			return { network: "tcp6", address: { host: latin(h.value), port, family: 6 } };
	}
	throw maError("not dialable");
}

/** A WebSocket address (SPEC 3.1): where the TCP connection goes and the URL for the upgrade. */
export type WsTarget = {
	/** tcp4/tcp6 for dns4/dns6, which resolve one family only. */
	network: "tcp" | "tcp4" | "tcp6";
	address: { host: string; port: number; family?: 4 | 6 };
	/** `/tls/ws` (wss), otherwise `/ws`. */
	tls: boolean;
	/** Starts with "/". */
	path: string;
	/** ws://… or wss://…, port always written out. */
	url: string;
};

/** How a WebSocket address `<ip4|ip6|dns|dns4|dns6>/tcp/<port>/[tls/]ws[/http-path/<p>]` is dialed (SPEC 2, 3.1); throws for any other multiaddr. */
export function webSocketTarget(b: Uint8Array): WsTarget {
	const cs = multiaddrComponents(b);
	const names = cs.map((c) => c.name);
	let i = 2;
	const tls = names[i] === "tls";
	if (tls) i++;
	if (names[1] !== "tcp" || names[i] !== "ws") throw maError("not a WebSocket address");
	i++;
	let path = "/";
	if (names[i] === "http-path") path += latin(cs[i++]!.value);
	if (i !== cs.length) throw maError("not a WebSocket address");
	const base = new Uint8Array([...b.subarray(0, componentsLength(cs.slice(0, 2)))]);
	const t = dialTarget(base);
	if (t.network === "unix") throw maError("not a WebSocket address");
	const a = t.address as { host: string; port: number; family?: 4 | 6 };
	const host = a.host.includes(":") ? `[${a.host}]` : a.host;
	return { network: t.network, address: a, tls, path, url: `${tls ? "wss" : "ws"}://${host}:${a.port}${path}` };
}

/** Length in bytes of the first components of a binary multiaddr. */
function componentsLength(cs: MaComponent[]): number {
	return cs.reduce((n, c) => n + uvarint(MA[c.name]).length + (SIZE[c.name] < 0 ? uvarint(c.value.length).length : 0) + c.value.length, 0);
}

/** Whether this is a direct address over the network: for TCP, WebSocket or QUIC (3.2). */
export function isNetAddr(b: Uint8Array): boolean {
	if (isWebSocket(b)) return true;
	const names = multiaddrComponents(b).map((c) => c.name);
	if (names.length === 3 && names[1] === "udp" && names[2] === "quic-v1") return names[0] !== "unix";
	try {
		return dialTarget(b).network !== "unix";
	} catch {
		return false;
	}
}

/**
 * A relay address (12.3) split into the address of the relay and its peer ID; `undefined`
 * for any other multiaddr or a relay that is not reached over tcp, WebSocket or QUIC.
 */
export function relayBase(b: Uint8Array): { base: Uint8Array; relay: Uint8Array } | undefined {
	try {
		const cs = multiaddrComponents(b);
		if (cs.length < 3 || cs.at(-1)!.name !== "alg-relay") return undefined;
		const base = b.slice(0, componentsLength(cs.slice(0, -1)));
		if (!isNetAddr(base)) return undefined;
		return { base, relay: cs.at(-1)!.value };
	} catch {
		return undefined;
	}
}

/** Why an address cannot be dialed, neither directly nor over a relay; `undefined` if it can. */
export function dialFault(b: Uint8Array): unknown {
	const base = relayBase(b)?.base ?? b;
	if (isWebSocket(base)) return undefined;
	try {
		dialTarget(base);
		return undefined;
	} catch (e) {
		return e;
	}
}

/** Whether a multiaddr is a WebSocket address (SPEC 3.1). */
export function isWebSocket(b: Uint8Array): boolean {
	try {
		webSocketTarget(b);
		return true;
	} catch {
		return false;
	}
}
