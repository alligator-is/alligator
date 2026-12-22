/**
 * Dialing multiaddrs in Node (SPEC 2, 3.1, 13.3): TCP, local transport, WebSocket and over a
 * relay, through an HTTP proxy if one applies. The parsing lives in multiaddr.ts, the race of
 * the attempts in secure.ts; the browser dials with browser.ts.
 */
import { tokenRefsOf, type TokenBundle } from "./token.ts";
import { alligatorError } from "./errors.ts";
import type { Hello } from "./hello.ts";
import { dialTarget, HAPPY_EYEBALLS_MS, isWebSocket, relayBase, webSocketTarget } from "./multiaddr.ts";
import type { HandshakeConfig } from "./noise.ts";
import { proxyFor, type ProxySetting } from "./proxy.ts";
import { relayConnectOwned } from "./relay.ts";
import { serveRpc } from "./rpc.ts";
import { raceAttempts, type Attempt } from "./secure.ts";
import { connectHello, type Address, type Opener, type SecureConn } from "./transport.ts";
import { wsOpener } from "./websocket.ts";

/**
 * What `connectHello` dials for a direct address: TCP, local transport or WebSocket
 * (3.1, `/ws` and `/tls/ws`); throws for anything else. `proxy` as in node.json
 * (default: from the environment) for TCP and WebSocket.
 */
export function dialAddress(b: Uint8Array, proxy?: ProxySetting): Address | Opener {
	if (isWebSocket(b)) return wsOpener(webSocketTarget(b), { proxy });
	const a = dialTarget(b).address;
	if (!("host" in a)) return a;
	const via = proxyFor(proxy, a.host, a.port);
	return via ? { ...a, proxy: via } : a;
}

/** Settings for `connectAddrsWith`. */
export type DialOptions = {
	/** Offset between two attempts (Happy Eyeballs). */
	delayMs?: number;
	/** Aborts all attempts. */
	signal?: AbortSignal;
	/** Tokens presented to a relay (`node.relay.connect`, 13.3); without them the token refs of the HELLO. */
	tokens?: TokenBundle[];
	/** `proxy` as in node.json (3.1); default: from the environment. */
	proxy?: ProxySetting;
};

/**
 * Connects to `cfg.remote` over a list of multiaddrs (Happy Eyeballs): attempt i
 * starts 250 ms after attempt i−1 or immediately when all running ones have failed. The
 * first complete handshake wins; the remaining attempts are aborted immediately,
 * later winners closed. Non-dialable addresses are skipped; addresses over a relay come
 * after the direct ones (PLANUNG U7). `signal` aborts all attempts.
 */
export function connectAddrs(addrs: Uint8Array[], cfg: HandshakeConfig, local: Omit<Hello, "peerId">, delayMs = HAPPY_EYEBALLS_MS, signal?: AbortSignal): Promise<SecureConn> {
	return connectAddrsWith(addrs, cfg, local, { delayMs, ...(signal ? { signal } : {}) });
}

/** Over a relay: own connection to it with the tokens for it, then `node.relay.connect` and the inner handshake. */
async function dialRelay(base: Uint8Array, relay: Uint8Array, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, tokens: TokenBundle[], signal: AbortSignal, proxy?: ProxySetting): Promise<SecureConn> {
	const hello = { features: local.features, tokenRefs: tokens.length ? tokenRefsOf(tokens) : local.tokenRefs };
	const at = dialAddress(base, proxy);
	const sc = await connectHello(at, { ...cfg, remote: relay }, hello, undefined, signal);
	const via = "host" in at ? { host: at.host, port: at.port, relay } : undefined;
	return relayConnectOwned(serveRpc(sc, undefined, { tokens }), cfg, local, signal, via);
}

/** `connectAddrs` with settings, e.g. the tokens for relays. */
export function connectAddrsWith(addrs: Uint8Array[], cfg: HandshakeConfig, local: Omit<Hello, "peerId">, opts: DialOptions = {}): Promise<SecureConn> {
	const targets: Attempt[] = [];
	const relayed: Attempt[] = [];
	let firstErr: unknown;
	for (const a of addrs) {
		const r = relayBase(a);
		if (r) {
			relayed.push((s) => dialRelay(r.base, r.relay, cfg, local, opts.tokens ?? [], s, opts.proxy));
			continue;
		}
		try {
			const t = dialAddress(a, opts.proxy);
			targets.push((s) => connectHello(t, cfg, local, undefined, s));
		} catch (e) {
			firstErr ??= e;
		}
	}
	targets.push(...relayed); // direct addresses first
	if (targets.length === 0) return Promise.reject(firstErr ?? alligatorError("multiaddr", "invalid multiaddr: no address"));
	return raceAttempts(targets, opts.delayMs ?? HAPPY_EYEBALLS_MS, opts.signal);
}
