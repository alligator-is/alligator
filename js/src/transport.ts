/**
 * Transport over byte streams (SPEC 3, 5, 9.2): 2-byte length prefix before every
 * Noise message, handshake with a time limit, silent failure, MAC errors close the
 * connection. States are plain objects, everything else is functions. The part without Node
 * (framing, initiator, send and receive) lives in secure.ts and is re-exported here.
 */
import { randomInt } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { isPipePath } from "./multiaddr.ts";
import { alligatorError, isAlligatorError } from "./errors.ts";
import { appliedLevel, checkHelloI, decodeHello, encodeHello, SUPPORTED_METADATA_LEVEL, withMetadataLevel, type Hello } from "./hello.ts";
import { createIdentity, peerIdProfile, type PeerId } from "./identity.ts";
import { kemRandom, pqHelloR, rekey, type PqResponse } from "./pq.ts";
import { connectProxy } from "./proxy.ts";
import { socketPathTooLong } from "./socket-path.ts";
import { readFirstMessage, writeHandshake, type HandshakeConfig, type NetworkKeys } from "./noise.ts";
import { connectHelloOnceVia, connectHelloVia, connectOpener, createFrameReader, encodeFrame, HANDSHAKE_TIMEOUT_MS, initiate, MAX_FAILURE_DELAY_MS, readFrame, stopReader, withTimeout, type FrameReader, type Opener, type SecureConn } from "./secure.ts";

export * from "./secure.ts";

/**
 * Options of the responder: handshake settings, the longest duration of the handshake
 * (default `HANDSHAKE_TIMEOUT_MS`) and the random delay before closing silently.
 */
export type AcceptOptions = {
	handshake: HandshakeConfig;
	timeoutMs?: number;
	/** Longest wait before closing silently; 0 = none. */
	failureDelayMs?: number;
};

/** Checks HELLO_I and the initiator's static key and returns HELLO_R. Throws = fail silently. */
export type Respond = (helloI: Uint8Array, remoteStatic: Uint8Array) => Uint8Array | Promise<Uint8Array>;

/**
 * Target of a connection: TCP or local (named pipe or Unix socket, SPEC 11.1). `proxy`
 * (`host:port`): TCP through this HTTP proxy with CONNECT (3.1).
 */
export type Address = { host: string; port: number; family?: 4 | 6; proxy?: string } | { path: string };

/**
 * Keepalive of every TCP connection (SPEC 4, PLANUNG LB1): probes after 30 s of silence;
 * interval and number are set by libuv (1 s, 10 probes), so a dead side is noticed after about
 * 40 s without a byte in the protocol.
 */
export const KEEPALIVE_IDLE_MS = 30_000;

/** Opens a connection as initiator and returns the remote side's HELLO_R. `signal` aborts the setup. */
export async function connect(address: Address | Opener, cfg: HandshakeConfig, hello: Uint8Array, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<{ conn: SecureConn; hello: Uint8Array }> {
	if ("host" in address && address.proxy) {
		// the tunnel first, then the handshake; together within timeoutMs
		const start = Date.now();
		const socket = await connectProxy(address.proxy, address.host, address.port, timeoutMs, signal);
		const reader = createFrameReader(socket);
		socket.resume(); // connectProxy hands it over paused
		try {
			return await withTimeout(initiate(socket, reader, Promise.resolve(), cfg, hello), Math.max(1, timeoutMs - (Date.now() - start)), signal);
		} catch (e) {
			socket.destroy();
			throw e;
		}
	}
	if ("open" in address) return connectOpener(address, cfg, hello, timeoutMs, signal);
	// on Windows any other path could lead to another machine (11.1)
	if ("path" in address && process.platform === "win32" && !isPipePath(address.path)) throw alligatorError("address", "only a named pipe of this machine");
	const long = "path" in address && socketPathTooLong(address.path);
	if (long) throw alligatorError("address", `local transport ${address.path}: ${long}`);
	const socket = "path" in address ? netConnect({ path: address.path }) : netConnect({ host: address.host, port: address.port, noDelay: true, keepAlive: true, keepAliveInitialDelay: KEEPALIVE_IDLE_MS, ...(address.family ? { family: address.family } : {}) });
	const reader = createFrameReader(socket);
	const opened = new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	try {
		return await withTimeout(initiate(socket, reader, opened, cfg, hello), timeoutMs, signal);
	} catch (e) {
		socket.destroy();
		throw e;
	}
}

/** Handshake as responder. If it fails, the connection is closed silently after a random delay (SPEC 4). */
export async function accept(socket: Socket, opts: AcceptOptions, respond: Respond): Promise<SecureConn> {
	socket.setNoDelay(true);
	socket.setKeepAlive(true, KEEPALIVE_IDLE_MS); // nothing for the local transport (pipe)
	const reader = createFrameReader(socket);
	try {
		return await withTimeout(respondHandshake(socket, reader, opts.handshake, respond), opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS);
	} catch {
		stopReader(reader);
		const max = opts.failureDelayMs ?? MAX_FAILURE_DELAY_MS;
		if (max > 0) await new Promise((r) => setTimeout(r, randomInt(max)));
		socket.destroy();
		throw alligatorError("handshake", "handshake failed");
	}
}

async function respondHandshake(socket: Socket, reader: FrameReader, cfg: HandshakeConfig, respond: Respond): Promise<SecureConn> {
	const { hs, payload, appKey } = readFirstMessage(cfg, cfg.net?.now().accept ?? [cfg.appKey], await readFrame(reader));
	const rs = hs.rs!;
	const helloR = await respond(payload, rs);
	const w = writeHandshake(hs, helloR);
	socket.write(encodeFrame(w.message));
	return { socket, reader, transport: w.transport!, remoteStatic: rs, initiator: false, live: false, level: 0, ...(cfg.net ? { oldKey: isOldKey(cfg.net, appKey) } : {}) };
}

/** Has a newer key taken over from this one? */
function isOldKey(net: NetworkKeys, appKey: string): boolean {
	const k = net.now();
	const i = k.accept.indexOf(appKey);
	return i < 0 || i > k.accept.indexOf(k.active);
}

/** After the active key at most this many older ones are tried when dialing (2.6). */
export const OLDER_KEYS_TRIED = 2;

function refuseExcluded(net: NetworkKeys | undefined, peer: PeerId | undefined): void {
	if (peer && net?.excluded(peer)) throw alligatorError("excluded", "this peer is excluded from the network");
}

/**
 * Opens a connection as initiator and exchanges HELLOs; `peerId` is set from the seed.
 * An invalid HELLO_R or a level that is too low is a connection error. In
 * profile pq the connection is rebuilt when a static key has to be exchanged first
 * (SPEC 4.1), at most twice. `signal` aborts the setup.
 *
 * With `cfg.net` it uses the key that applies now. If the other side closes without a word, it may
 * not know that key yet: then follow up to two older ones that still count (2.6), all together
 * within `timeoutMs`.
 */
export async function connectHello(address: Address | Opener, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<SecureConn> {
	const dial = (c: HandshakeConfig, ms: number) => connectHelloVia((c, h, t, s) => connect(address, c, h, t, s), c, local, ms, signal);
	const { net } = cfg;
	if (!net) return dial(cfg, timeoutMs);
	refuseExcluded(net, cfg.remote);
	const { active, accept } = net.now();
	const end = Date.now() + timeoutMs;
	let first: unknown;
	for (const appKey of accept.slice(accept.indexOf(active)).slice(0, 1 + OLDER_KEYS_TRIED)) {
		const left = end - Date.now();
		if (first !== undefined && (left <= 0 || signal?.aborted)) break;
		try {
			const conn = await dial({ ...cfg, appKey }, left);
			conn.oldKey = isOldKey(net, appKey);
			return conn;
		} catch (e) {
			// only what a wrong key looks like; everything else would fail again
			if (!isAlligatorError(e, "handshake")) throw first ?? e;
			first ??= e;
		}
	}
	throw first;
}

/**
 * A single setup without rebuild. In profile pq it can fail with `static-key-fetched` or
 * `static-key-wanted`; a new setup then succeeds. With `cfg.net` only the key that applies now.
 */
export async function connectHelloOnce(address: Address | Opener, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, timeoutMs = HANDSHAKE_TIMEOUT_MS, sendOwn = false, signal?: AbortSignal): Promise<SecureConn> {
	refuseExcluded(cfg.net, cfg.remote);
	const appKey = cfg.net?.now().active ?? cfg.appKey;
	const conn = await connectHelloOnceVia((c, h, t, s) => connect(address, c, h, t, s), { ...cfg, appKey }, local, timeoutMs, sendOwn, signal);
	if (cfg.net) conn.oldKey = isOldKey(cfg.net, appKey);
	return conn;
}

/**
 * Handshake as responder with HELLO: check HELLO_I (format, profile, peer ID matches `rs`)
 * and send HELLO_R with the applied level. Every error makes the handshake fail
 * silently. `check` (optional) can additionally reject HELLO_I (throw).
 */
export async function acceptHello(socket: Socket, opts: AcceptOptions, local: Omit<Hello, "peerId">, check?: (h: Hello) => void, refsFor?: (peer: Uint8Array) => Uint8Array[]): Promise<SecureConn> {
	let remote: Hello | undefined;
	let level = 0;
	let named = 0n;
	let pq: PqResponse;
	const cfg = opts.handshake;
	const conn = await accept(socket, opts, (helloI, rs) => {
		const h = decodeHello(helloI, true, cfg.profile);
		if (peerIdProfile(h.peerId!) !== opts.handshake.profile) throw alligatorError("hello", "wrong profile");
		checkHelloI(h, rs);
		refuseExcluded(cfg.net, h.peerId);
		check?.(h);
		remote = h;
		level = appliedLevel(local.features, h.features);
		if (level > SUPPORTED_METADATA_LEVEL) throw alligatorError("hello", "metadata level not supported");
		// the own token-refs for this peer (8.7, PLANUNG EL26): known only after HELLO_I
		const r: Hello = { ...local, ...(refsFor ? { tokenRefs: refsFor(h.peerId!) } : {}), features: withMetadataLevel(local.features, level) };
		named = r.features;
		if (cfg.profile === "pq") pq = pqHelloR(cfg, createIdentity(cfg.seed, "pq"), h, r, kemRandom(cfg));
		return encodeHello(r, false);
	});
	if (cfg.profile === "pq") {
		if (!pq) {
			// Static key exchange only: no frames, close right away (4.1).
			conn.socket.end();
			throw alligatorError("handshake", "static key exchange only");
		}
		rekey(conn.transport, false, pq.ssE, pq.ssR, pq.ssI);
	}
	conn.remoteHello = remote;
	conn.remotePeerId = remote?.peerId;
	conn.level = level;
	conn.named = named;
	return conn;
}
