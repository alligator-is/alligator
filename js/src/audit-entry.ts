/**
 * An entry of the audit log (SPEC 9.3, 13.3) and how it is written: the pseudonym of the peer,
 * the forms of IP addresses and the CBOR value. `audit.ts` keeps the log. Same in
 * go/audit_entry.go and rust/src/audit_entry.rs (vectors/audit.json).
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { isUint, type Value } from "./cbor.ts";

/**
 * forbidden: 403; busy: 429, the check of the right took too long (HL3); token: invalid token; conn: connection
 * error; rejected: rejected; invite: redemption of an invitation (EL19); dropped: over a limit; only with `log.access` (LF11) open: connection admitted, call: method accepted.
 */
export type AuditKind = "forbidden" | "busy" | "token" | "conn" | "rejected" | "invite" | "dropped" | "open" | "call";

/**
 * An entry of the audit log: time (Unix time in ms), kind, the peer's pseudonym
 * (16 bytes) or `null`, the canonical IP address (truncated after 7 days) or `null`, and
 * a detail text.
 */
export type AuditEntry = { time: number; kind: AuditKind; peer: Uint8Array | null; ip: string | null; detail: string };

/** Pseudonym of a peer ID: BLAKE2s-128 keyed with the log-key (13.3). */
export function auditPseudonym(key: Uint8Array, peerId: Uint8Array): Uint8Array {
	return blake2s(peerId, { key, dkLen: 16 });
}

function ipv4(s: string): number[] | undefined {
	const p = s.split(".");
	if (p.length !== 4 || !p.every((x) => /^(0|[1-9]\d{0,2})$/.test(x) && Number(x) <= 255)) return undefined;
	return p.map(Number);
}

function ipv6(s: string): number[] | undefined {
	if (s.includes(".")) {
		// last 32 bits written as IPv4 (::ffff:192.0.2.1)
		const c = s.lastIndexOf(":");
		const v4 = ipv4(s.slice(c + 1));
		if (!v4) return undefined;
		s = `${s.slice(0, c + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
	}
	const parts = s.split("::");
	if (parts.length > 2) return undefined;
	const group = (x: string) => (x === "" ? [] : x.split(":"));
	const h = group(parts[0]!);
	const t = group(parts[1] ?? "");
	if (![...h, ...t].every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return undefined;
	const n = h.length + t.length;
	if (parts.length === 1 ? n !== 8 : n > 7) return undefined;
	return [...h, ...Array<string>(8 - n).fill("0"), ...t].map((x) => parseInt(x, 16));
}

/** IPv6 per RFC 5952: lowercase, no leading zeros, the longest run of at least two zero groups as `::`. */
export function formatIpv6(g: number[]): string {
	let best = -1;
	let len = 0;
	for (let i = 0; i < 8; ) {
		if (g[i] !== 0) {
			i++;
			continue;
		}
		let j = i;
		while (j < 8 && g[j] === 0) j++;
		if (j - i > len && j - i >= 2) [best, len] = [i, j - i];
		i = j;
	}
	const hex = (a: number[]) => a.map((x) => x.toString(16)).join(":");
	return best < 0 ? hex(g) : `${hex(g.slice(0, best))}::${hex(g.slice(best + len))}`;
}

/**
 * Canonical form of an IP address for the log: IPv4 dotted, IPv6 per RFC 5952,
 * IPv4 in IPv6 (`::ffff:a.b.c.d`) as IPv4, without zone. undefined for an invalid address.
 */
export function canonicalIp(address: string): string | undefined {
	const a = address.replace(/%.*$/, "");
	const v4 = ipv4(a);
	if (v4) return v4.join(".");
	const g = a.includes(":") ? ipv6(a) : undefined;
	if (!g) return undefined;
	if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join(".");
	return formatIpv6(g);
}

/** Truncation per 13.3: IPv4 to /24, IPv6 to /48. Already truncated ones stay the same. */
export function truncateIp(ip: string): string {
	if (ip.includes("/")) return ip;
	const v4 = ipv4(ip);
	if (v4) return `${v4[0]}.${v4[1]}.${v4[2]}.0/24`;
	const g = ipv6(ip);
	if (!g) return ip;
	return `${formatIpv6([g[0]!, g[1]!, g[2]!, 0, 0, 0, 0, 0])}/48`;
}

/** Entry as CBOR value `[time-ms, kind, peer / null, ip / null, detail]`, as stored in the daily files. */
export function auditEntryValue(e: AuditEntry): Value {
	return [e.time, e.kind, e.peer, e.ip, e.detail];
}

const KINDS = new Set(["forbidden", "busy", "token", "conn", "rejected", "invite", "dropped", "open", "call"]);

/** Reads an entry from its CBOR value; `undefined` if the value is not a valid entry. */
export function auditEntryFromValue(v: Value): AuditEntry | undefined {
	if (!Array.isArray(v) || v.length !== 5) return undefined;
	const [time, kind, peer, ip, detail] = v;
	if (!isUint(time) || typeof kind !== "string" || !KINDS.has(kind)) return undefined;
	if (!(peer === null || (peer instanceof Uint8Array && peer.length === 16)) || !(ip === null || typeof ip === "string") || typeof detail !== "string") return undefined;
	return { time, kind: kind as AuditKind, peer, ip, detail };
}
