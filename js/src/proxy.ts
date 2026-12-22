/**
 * HTTP proxy for outgoing connections (SPEC 3.1, PLANUNG WS.7b): `CONNECT host:port`, then the
 * tunnel carries TCP, `/ws` or `/tls/ws` as if it were the direct connection. No sign-in at the
 * proxy. Same rules as `go/proxy.go` and `rust/src/proxy.rs`.
 */
import { BlockList, connect as netConnect, isIP, type Socket } from "node:net";
import { alligatorError } from "./errors.ts";
import { HANDSHAKE_TIMEOUT_MS, KEEPALIVE_IDLE_MS } from "./transport.ts";
import { readHead } from "./websocket.ts";

/** `proxy` from node.json: `null`/`undefined` = from the environment, `false` = none, or `http://host:port`. */
export type ProxySetting = string | false | null | undefined;

const env = (...names: string[]) => names.map((n) => process.env[n]).find((v) => v) ?? "";

/** `host` without brackets and `port` of `host:port` (IPv6 in brackets). */
function splitHostPort(s: string): { host: string; port: number } | undefined {
	const m = /^\[([^\]]+)\]:(\d+)$/.exec(s) ?? /^([^:]+):(\d+)$/.exec(s);
	return m ? { host: m[1]!, port: Number(m[2]) } : undefined;
}

const joinHostPort = (host: string, port: number) => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);

/**
 * A proxy URL as `host:port`: `http://host[:port]` or `host[:port]`, port 80 if missing;
 * anything else (`https://`, user, path) counts as no proxy.
 */
function proxyHostPort(v: string): string | undefined {
	let u: URL;
	try {
		u = new URL(v.includes("://") ? v : `http://${v}`);
	} catch {
		return undefined;
	}
	if (u.protocol !== "http:" || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash || !u.hostname) return undefined;
	return joinHostPort(u.hostname.replace(/^\[|\]$/g, ""), u.port ? Number(u.port) : 80);
}

/** localhost and loopback addresses never go through a proxy. */
function isLoopbackHost(host: string): boolean {
	const h = host.toLowerCase();
	if (h === "localhost" || h.endsWith(".localhost")) return true;
	if (isIP(h) === 4) return h.startsWith("127.");
	if (isIP(h) === 6) return h === "::1" || /^::ffff:127\./.test(h);
	return false;
}

/** IPv4-mapped IPv6 as IPv4. */
const unmap = (ip: string) => ip.toLowerCase().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, "$1");

/**
 * Whether `NO_PROXY` exempts `host:port`: `*` exempts all; an entry is an IP, an IP prefix
 * (`a.b.c.d/n`), a name (`example.com` also matches its subdomains, `.example.com` only them),
 * each optionally with `:port`; case does not matter.
 */
export function noProxyMatch(noProxy: string, host: string, port: number): boolean {
	const h = unmap(host.toLowerCase().replace(/\.$/, ""));
	const ipKind = isIP(h);
	for (let e of noProxy.split(/[,\s]+/).filter(Boolean)) {
		e = e.toLowerCase();
		if (e === "*") return true;
		const slash = e.indexOf("/");
		if (slash > 0) {
			const net = unmap(e.slice(0, slash));
			const bits = Number(e.slice(slash + 1));
			const kind = isIP(net);
			if (!kind || !ipKind || kind !== ipKind || !Number.isInteger(bits)) continue;
			const bl = new BlockList();
			try {
				bl.addSubnet(net, bits, kind === 4 ? "ipv4" : "ipv6");
			} catch {
				continue;
			}
			if (bl.check(h, ipKind === 4 ? "ipv4" : "ipv6")) return true;
			continue;
		}
		let name = e;
		const hp = splitHostPort(e);
		if (hp && !isIP(e)) {
			if (hp.port !== port) continue;
			name = hp.host;
		}
		name = unmap(name.replace(/^\[|\]$/g, ""));
		if (isIP(name)) {
			if (ipKind && name === h) return true;
			continue;
		}
		if (name.startsWith(".") ? h.endsWith(name) : h === name || h.endsWith(`.${name}`)) return true;
	}
	return false;
}

/**
 * Through which proxy (`host:port`) a connection to `host:port` goes; `undefined` = directly.
 * From the environment: `HTTPS_PROXY` for `/tls/ws` and TCP, `HTTP_PROXY` for `/ws`, both with
 * `NO_PROXY` (upper case before lower case). Loopback is always direct.
 */
export function proxyFor(setting: ProxySetting, host: string, port: number, plainWs = false): string | undefined {
	if (isLoopbackHost(host) || setting === false) return undefined;
	if (typeof setting === "string") return proxyHostPort(setting);
	const v = plainWs ? env("HTTP_PROXY", "http_proxy") : env("HTTPS_PROXY", "https_proxy");
	if (!v || noProxyMatch(env("NO_PROXY", "no_proxy"), host, port)) return undefined;
	return proxyHostPort(v);
}

/** The proxy refused CONNECT (`status`, e.g. 403) or gave no valid answer (0). */
export function proxyError(proxy: string, status: number): Error {
	return Object.assign(alligatorError("proxy", status ? `proxy ${proxy} refused CONNECT with ${status}` : `proxy ${proxy}: no valid answer to CONNECT`), { status });
}

/**
 * Opens a TCP connection to `host:port` through `proxy` with CONNECT. An answer other than 2xx,
 * or none within `timeoutMs`, is an error; the socket is then closed. The socket comes back
 * paused and without listeners.
 */
export function connectProxy(proxy: string, host: string, port: number, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<Socket> {
	const at = splitHostPort(proxy);
	if (!at) return Promise.reject(proxyError(proxy, 0));
	return new Promise((resolve, reject) => {
		const s = netConnect({ host: at.host, port: at.port, noDelay: true, keepAlive: true, keepAliveInitialDelay: KEEPALIVE_IDLE_MS });
		let settled = false;
		const cleanup = () => {
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			s.off("error", fail);
		};
		const fail = (e: unknown) => {
			if (settled) return;
			cleanup();
			s.destroy();
			reject(e);
		};
		const timer = setTimeout(() => fail(proxyError(proxy, 0)), timeoutMs);
		const onAbort = () => fail(signal?.reason ?? alligatorError("aborted", "aborted"));
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
		s.on("error", fail);
		s.once("connect", () => {
			const target = joinHostPort(host, port);
			s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
			void readHead(s).then((h) => {
				if (settled) return;
				const status = h ? Number(/^HTTP\/1\.\d (\d{3})(?: |$)/.exec(h.line)?.[1] ?? 0) : 0;
				if (!h || status < 200 || status > 299 || h.rest.length > 0) return fail(proxyError(proxy, h?.rest.length && status < 300 && status >= 200 ? 0 : status));
				cleanup();
				resolve(s);
			});
		});
	});
}
