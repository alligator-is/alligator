/**
 * Checks of single values in node.json (SPEC 2, 3.1, 11.4): URLs, origins, proxies, addresses
 * to listen on and integers, and the summary line at startup.
 */
import { isNetAddr, isQuicAddr, parseMultiaddr, webSocketTarget } from "./multiaddr.ts";
import type { IssueCode } from "./config.ts";
import type { LoadedNode } from "./config-load.ts";

/**
 * URL of a pkarr relay: `http://` or `https://`, then a host, at most 256 characters,
 * only visible ASCII, without `?` and `#` (same in Go and Rust).
 */
export function isRelayUrl(s: string): boolean {
	const rest = s.startsWith("https://") ? s.slice(8) : s.startsWith("http://") ? s.slice(7) : undefined;
	if (rest === undefined || s.length > 256 || rest.startsWith("/") || rest === "") return false;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x21 || c > 0x7e || c === 0x3f || c === 0x23) return false;
	}
	return true;
}

/** Whether a multiaddr parses (helper for host checks with the rules from SPEC 2). */
function parses(ma: string): boolean {
	try {
		parseMultiaddr(ma);
		return true;
	} catch {
		return false;
	}
}

/** Host in a URL: DNS name, IPv4 or `[IPv6]` (rules of SPEC 2). */
function isUrlHost(h: string): boolean {
	if (h.startsWith("[") && h.endsWith("]")) return parses(`/ip6/${h.slice(1, -1)}`);
	if (h.includes("/") || h.includes(":")) return false;
	return /^[0-9.]+$/.test(h) ? parses(`/ip4/${h}`) : parses(`/dns/${h}`);
}

/** Port 1 to 65535, decimal without leading zeros. */
function isUrlPort(p: string): boolean {
	return /^[1-9][0-9]{0,4}$/.test(p) && Number(p) <= 65535;
}

/** Splits `host[:port]` (IPv6 in brackets); `undefined` if malformed. */
function hostPort(s: string): { host: string; port?: string } | undefined {
	const m = /^(\[[^\]]*\]|[^:[\]]*)(?::([^:]*))?$/.exec(s);
	return m ? { host: m[1]!, port: m[2] } : undefined;
}

/** Origin for `ws.origins`: `http://` or `https://`, a host, optional port, no path (3.1). */
export function isOrigin(s: string): boolean {
	const rest = s.startsWith("https://") ? s.slice(8) : s.startsWith("http://") ? s.slice(7) : undefined;
	const hp = rest === undefined ? undefined : hostPort(rest);
	return !!hp && isUrlHost(hp.host) && (hp.port === undefined || isUrlPort(hp.port));
}

/** Entry of `ws.trustedProxies`: IP address or prefix `a.b.c.d/n`, `ip6/n`. */
export function isTrustedProxy(s: string): boolean {
	const [addr = "", bits, more] = s.split("/");
	if (more !== undefined) return false;
	const v6 = addr.includes(":");
	if (!parses(v6 ? `/ip6/${addr}` : `/ip4/${addr}`)) return false;
	return bits === undefined || (/^(0|[1-9][0-9]{0,2})$/.test(bits) && Number(bits) <= (v6 ? 128 : 32));
}

/** `proxy`: `http://host:port`, visible ASCII, at most 256 characters (3.1). */
export function isProxyUrl(s: string): boolean {
	if (!s.startsWith("http://") || s.length > 256 || !/^[\x21-\x7e]+$/.test(s)) return false;
	const hp = hostPort(s.slice(7));
	return !!hp && isUrlHost(hp.host) && hp.port !== undefined && isUrlPort(hp.port);
}

/** Start contact of the Mainline DHT: `host:port` with a DNS name or an IPv4 address. */
export function isHostPort(s: string): boolean {
	const hp = hostPort(s);
	return !!hp && !hp.host.startsWith("[") && isUrlHost(hp.host) && hp.port !== undefined && isUrlPort(hp.port);
}

/** Target of a port forwarding (12.6): `host:port` with a DNS name, an IPv4 address or `[IPv6]`. */
export function isForwardTarget(s: string): boolean {
	const hp = hostPort(s);
	return !!hp && isUrlHost(hp.host) && hp.port !== undefined && isUrlPort(hp.port);
}

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Multiaddr text to listen on: `/ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>`, optionally followed
 * by `/ws` or `/tls/ws` and `/http-path/<p>`, or `…/udp/<port>/quic-v1` (same rules as
 * `parseMultiaddr`, SPEC 2, 3.1, 3.2). `runNode` refuses the last: this library has no QUIC.
 */
export function isListenAddr(s: string): boolean {
	try {
		return isNetAddr(parseMultiaddr(s));
	} catch {
		return false;
	}
}

/** Whether an address from `listen` is a QUIC address (3.2). */
export function isQuicListen(s: string): boolean {
	try {
		return isQuicAddr(parseMultiaddr(s));
	} catch {
		return false;
	}
}

/** Whether an address from `listen` is a WebSocket address (3.1). */
export function isWsListen(s: string): boolean {
	try {
		webSocketTarget(parseMultiaddr(s));
		return true;
	} catch {
		return false;
	}
}

/** Host and port of an address from `listen` (assumes a valid address). */
export function listenHostPort(ma: string): { host: string; port: number } {
	const [, , host = "", , port = "0"] = ma.split("/");
	return { host, port: Number(port) };
}

/** One line to confirm at startup (same in TS, Go and Rust). */
export function configSummary(n: LoadedNode): string {
	const c = n.config;
	return `config ok: profile=${c.profile} mode=${c.mode} roots=${c.roots.length} facts=${n.access.length} listen=${c.listen.join(",") || "-"}`;
}

/** Integer in range; `1.0` and `1e3` count as integers (same in all three languages). */
export function checkInt(v: unknown, min: number, max: number): IssueCode | undefined {
	if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v)) return "type";
	return v < min || v > max ? "range" : undefined;
}
