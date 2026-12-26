/**
 * Dialing multiaddrs in Node (SPEC 2, 3.1, 12.3): TCP, local transport, WebSocket and over a
 * relay, through an HTTP proxy if one applies. The parsing lives in multiaddr.ts, the race of
 * the attempts in secure.ts; the browser dials with browser.ts.
 */
import { tokenRefsOf, type TokenBundle } from "./token.ts";
import { alligatorError } from "./errors.ts";
import type { Hello } from "./hello.ts";
import { dialFault, dialTarget, HAPPY_EYEBALLS_MS, isWebSocket, relayBase, webSocketTarget } from "./multiaddr.ts";
import type { HandshakeConfig } from "./noise.ts";
import { proxyFor, type ProxySetting } from "./proxy.ts";
import { relayConnect, relayConnectOwned } from "./relay.ts";
import { serveRpc, type RpcConn } from "./rpc.ts";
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
	/** Tokens presented to a relay (`node.relay.connect`, 12.3); without them the token refs of the HELLO. */
	tokens?: TokenBundle[];
	/** `proxy` as in node.json (3.1); default: from the environment. */
	proxy?: ProxySetting;
	/** The own tokens for the own connection to a relay; replaces `tokens` (8.7, PLANUNG EL26). */
	tokensFor?: (peer: Uint8Array) => TokenBundle[];
	/**
	 * Connection to a relay for an address over it (PLANUNG VM6c): e.g. an open one of the
	 * node. `release` is called when the inner connection ends or the attempt fails. Without
	 * it every attempt opens its own connection to the relay, closed with the inner one.
	 */
	relay?: (base: Uint8Array, relay: Uint8Array, signal: AbortSignal) => Promise<{ conn: RpcConn; release: () => void }>;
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
async function dialRelay(base: Uint8Array, relay: Uint8Array, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, tokens: TokenBundle[], signal: AbortSignal, proxy?: ProxySetting, chosen = false): Promise<SecureConn> {
	// chosen: the tokens were picked for the relay (EL26), so their refs even when none
	const hello = { features: local.features, tokenRefs: tokens.length || chosen ? tokenRefsOf(tokens) : local.tokenRefs };
	const at = dialAddress(base, proxy);
	const sc = await connectHello(at, { ...cfg, remote: relay }, hello, undefined, signal);
	const via = "host" in at ? { host: at.host, port: at.port, relay } : undefined;
	return relayConnectOwned(serveRpc(sc, undefined, { tokens }), cfg, local, signal, via);
}

/** Over a connection to the relay that `get` gives (VM6c); it stays when the inner one ends. */
async function dialRelayVia(get: NonNullable<DialOptions["relay"]>, base: Uint8Array, relay: Uint8Array, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, signal: AbortSignal): Promise<SecureConn> {
	const { conn, release } = await get(base, relay, signal);
	try {
		const sc = await relayConnect(conn, cfg, local, signal);
		sc.socket.once("close", release);
		return sc;
	} catch (e) {
		release();
		throw e;
	}
}

/**
 * One attempt for an address: direct up to the handshake with HELLO, or over a relay (with
 * `opts.relay` over a connection the node gives). Throws for an address that cannot be dialed.
 */
export function dialAttempt(a: Uint8Array, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, opts: DialOptions = {}): Attempt {
	const r = relayBase(a);
	if (r) {
		const fault = dialFault(a);
		if (fault) throw fault;
		const via = opts.relay;
		return (s) => (via ? dialRelayVia(via, r.base, r.relay, cfg, local, s) : dialRelay(r.base, r.relay, cfg, local, opts.tokensFor ? opts.tokensFor(r.relay) : (opts.tokens ?? []), s, opts.proxy, !!opts.tokensFor));
	}
	const t = dialAddress(a, opts.proxy);
	return (s) => connectHello(t, cfg, local, undefined, s);
}

/** `connectAddrs` with settings, e.g. the tokens for relays. */
export function connectAddrsWith(addrs: Uint8Array[], cfg: HandshakeConfig, local: Omit<Hello, "peerId">, opts: DialOptions = {}): Promise<SecureConn> {
	const targets: Attempt[] = [];
	const relayed: Attempt[] = [];
	let firstErr: unknown;
	for (const a of addrs) {
		try {
			(relayBase(a) ? relayed : targets).push(dialAttempt(a, cfg, local, opts));
		} catch (e) {
			firstErr ??= e;
		}
	}
	targets.push(...relayed); // direct addresses first
	if (targets.length === 0) return Promise.reject(firstErr ?? alligatorError("multiaddr", "invalid multiaddr: no address"));
	return raceAttempts(targets, opts.delayMs ?? HAPPY_EYEBALLS_MS, opts.signal);
}
