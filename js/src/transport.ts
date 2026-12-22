/**
 * Transport over byte streams (SPEC 3, 5, 9.2): 2-byte length prefix before every
 * Noise message, handshake with a time limit, silent failure, MAC errors close the
 * connection. States are plain objects, everything else is functions.
 */
import { randomInt } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { isAlligatorError, alligatorError } from "./errors.ts";
import { appliedLevel, checkHelloI, decodeHello, encodeHello, metadataLevel, SUPPORTED_METADATA_LEVEL, withMetadataLevel, type Hello } from "./hello.ts";
import { createIdentity, peerIdProfile, type PeerId } from "./identity.ts";
import { kemRandom, pqFinishInitiator, pqHelloI, pqHelloR, rekey, STATIC_KEY_FETCHED, STATIC_KEY_WANTED, type PqInitiator, type PqResponse } from "./pq.ts";
import { connectProxy } from "./proxy.ts";
import { createInitiator, createResponder, decryptWithAd, encryptWithAd, readHandshake, remoteStatic, writeHandshake, type HandshakeConfig, type Transport } from "./noise.ts";

export const MAX_NOISE_MESSAGE = 65535;
/** Largest plaintext of a transport message (SPEC 5). */
export const MAX_PLAINTEXT = MAX_NOISE_MESSAGE - 16;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const MAX_FAILURE_DELAY_MS = 1_000;
/**
 * Not yet decrypted bytes above which the socket is no longer read. Small
 * (a few messages), so that the byte budget of the call layer really limits
 * memory (SPEC 6.5, 9.2).
 */
export const MAX_BUFFERED = 256 * 1024;
const EMPTY = new Uint8Array(0);

/** Reads length-prefixed Noise messages from a socket. */
export type FrameReader = {
	socket: Socket;
	pending: Buffer;
	messages: Uint8Array[];
	buffered: number;
	waiters: Array<{ resolve: (m: Uint8Array) => void; reject: (e: Error) => void }>;
	error: Error | undefined;
};

/** A connection after the handshake. */
export type SecureConn = {
	socket: Socket;
	reader: FrameReader;
	transport: Transport;
	/** Static X25519 key of the remote side. */
	remoteStatic: Uint8Array;
	/** True on the side that opened the connection. */
	initiator: boolean;
	/** The responder has received a valid transport message from the initiator (B7). */
	live: boolean;
	/** HELLO of the remote side and applied metadata level (only after connectHello/acceptHello). */
	remoteHello?: Hello;
	/** Peer ID of the remote side (after connectHello/acceptHello). */
	remotePeerId?: PeerId;
	level: number;
};

/**
 * May this side send its own CALLs and NOTIFYs? The responder only after the first
 * valid transport message from the initiator, because message 1 may be a replay (SPEC 4, B7).
 */
export function mayInitiate(conn: SecureConn): boolean {
	return conn.initiator || conn.live;
}

export type AcceptOptions = {
	handshake: HandshakeConfig;
	timeoutMs?: number;
	/** Longest wait before closing silently; 0 = none. */
	failureDelayMs?: number;
};

/** Checks HELLO_I and the initiator's static key and returns HELLO_R. Throws = fail silently. */
export type Respond = (helloI: Uint8Array, remoteStatic: Uint8Array) => Uint8Array | Promise<Uint8Array>;

function connectionError() {
	return alligatorError("connection", "connection error");
}

/** Length prefix + message. */
export function encodeFrame(msg: Uint8Array): Uint8Array {
	if (msg.length === 0 || msg.length > MAX_NOISE_MESSAGE) throw alligatorError("frame-length", "invalid length");
	const out = new Uint8Array(2 + msg.length);
	out[0] = msg.length >>> 8;
	out[1] = msg.length & 0xff;
	out.set(msg, 2);
	return out;
}

export function createFrameReader(socket: Socket): FrameReader {
	const r: FrameReader = { socket, pending: Buffer.alloc(0), messages: [], buffered: 0, waiters: [], error: undefined };
	socket.on("data", (chunk: Buffer) => onData(r, chunk));
	socket.on("end", () => fail(r, alligatorError("closed", "connection closed")));
	socket.on("close", () => fail(r, alligatorError("closed", "connection closed")));
	socket.on("error", (e) => fail(r, e));
	return r;
}

function onData(r: FrameReader, chunk: Buffer): void {
	if (r.error) return;
	r.pending = r.pending.length ? Buffer.concat([r.pending, chunk]) : chunk;
	while (r.pending.length >= 2) {
		const n = r.pending.readUInt16BE(0);
		if (n === 0) {
			r.socket.destroy();
			fail(r, connectionError());
			return;
		}
		if (r.pending.length < 2 + n) break;
		const msg = new Uint8Array(r.pending.subarray(2, 2 + n));
		r.pending = r.pending.subarray(2 + n);
		const w = r.waiters.shift();
		if (w) w.resolve(msg);
		else {
			r.messages.push(msg);
			r.buffered += n;
		}
	}
	if (r.buffered + r.pending.length > MAX_BUFFERED) r.socket.pause();
}

function fail(r: FrameReader, e: Error): void {
	if (r.error) return;
	r.error = e;
	for (const w of r.waiters.splice(0)) w.reject(e);
}

/** Next Noise message. */
export function readFrame(r: FrameReader): Promise<Uint8Array> {
	const m = r.messages.shift();
	if (m) {
		r.buffered -= m.length;
		if (r.socket.isPaused() && r.buffered + r.pending.length <= MAX_BUFFERED) r.socket.resume();
		return Promise.resolve(m);
	}
	if (r.error) return Promise.reject(r.error);
	return new Promise((resolve, reject) => r.waiters.push({ resolve, reject }));
}

function withTimeout<T>(p: Promise<T>, ms: number, socket: Socket, signal?: AbortSignal): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	let onAbort: (() => void) | undefined;
	const t = new Promise<never>((_, reject) => {
		const fail = () => {
			socket.destroy();
			reject(alligatorError("handshake", "handshake failed"));
		};
		timer = setTimeout(fail, ms);
		// Aborted from outside (e.g. another attempt won): close the socket right away
		if (signal?.aborted) fail();
		onAbort = fail;
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([p, t]).finally(() => {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	});
}

/**
 * Target of a connection: TCP or local (named pipe or Unix socket, SPEC 11.1). `proxy`
 * (`host:port`): TCP through this HTTP proxy with CONNECT (3.1).
 */
export type Address = { host: string; port: number; family?: 4 | 6; proxy?: string } | { path: string };
/** Any other byte stream (e.g. over a relay, 13.3): `open` is called once per attempt. */
export type Opener = { open: () => Socket };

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
			return await withTimeout(initiate(socket, reader, Promise.resolve(), cfg, hello), Math.max(1, timeoutMs - (Date.now() - start)), socket, signal);
		} catch (e) {
			socket.destroy();
			throw e;
		}
	}
	if ("open" in address) {
		const socket = address.open();
		const reader = createFrameReader(socket);
		try {
			return await withTimeout(initiate(socket, reader, Promise.resolve(), cfg, hello), timeoutMs, socket, signal);
		} catch (e) {
			socket.destroy();
			throw e;
		}
	}
	const socket = "path" in address ? netConnect({ path: address.path }) : netConnect({ host: address.host, port: address.port, noDelay: true, keepAlive: true, keepAliveInitialDelay: KEEPALIVE_IDLE_MS, ...(address.family ? { family: address.family } : {}) });
	const reader = createFrameReader(socket);
	const opened = new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	try {
		return await withTimeout(initiate(socket, reader, opened, cfg, hello), timeoutMs, socket, signal);
	} catch (e) {
		socket.destroy();
		throw e;
	}
}

async function initiate(socket: Socket, reader: FrameReader, opened: Promise<void>, cfg: HandshakeConfig, hello: Uint8Array) {
	await opened;
	const hs = createInitiator(cfg);
	socket.write(encodeFrame(writeHandshake(hs, hello).message));
	const m2 = await readFrame(reader).catch((e: unknown) => {
		// a proxy that refused or did not answer stays recognizable (3.1)
		throw isAlligatorError(e, "proxy") ? e : alligatorError("handshake", "handshake failed");
	});
	const r = readHandshake(hs, m2);
	return { conn: { socket, reader, transport: r.transport!, remoteStatic: remoteStatic(hs)!, initiator: true, live: true, level: 0 }, hello: r.payload };
}

/** Handshake as responder. If it fails, the connection is closed silently after a random delay (SPEC 4). */
export async function accept(socket: Socket, opts: AcceptOptions, respond: Respond): Promise<SecureConn> {
	socket.setNoDelay(true);
	socket.setKeepAlive(true, KEEPALIVE_IDLE_MS); // nothing for the local transport (pipe)
	const reader = createFrameReader(socket);
	try {
		return await withTimeout(respondHandshake(socket, reader, opts.handshake, respond), opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS, socket);
	} catch {
		const max = opts.failureDelayMs ?? MAX_FAILURE_DELAY_MS;
		if (max > 0) await new Promise((r) => setTimeout(r, randomInt(max)));
		socket.destroy();
		throw alligatorError("handshake", "handshake failed");
	}
}

async function respondHandshake(socket: Socket, reader: FrameReader, cfg: HandshakeConfig, respond: Respond): Promise<SecureConn> {
	const hs = createResponder(cfg);
	const helloI = readHandshake(hs, await readFrame(reader)).payload;
	const rs = remoteStatic(hs)!;
	const helloR = await respond(helloI, rs);
	const w = writeHandshake(hs, helloR);
	socket.write(encodeFrame(w.message));
	return { socket, reader, transport: w.transport!, remoteStatic: rs, initiator: false, live: false, level: 0 };
}

let sent = 0;

/** Bytes this process has sent over all secure connections (for `node.load.*`, PLANUNG L12). */
export function bytesSent(): number {
	return sent;
}

/** Encrypts a plaintext (at most 65519 bytes) and sends it. */
export function send(conn: SecureConn, plaintext: Uint8Array): void {
	if (plaintext.length > MAX_PLAINTEXT) throw alligatorError("message-too-large", "plaintext larger than 65519 bytes");
	const frame = encodeFrame(encryptWithAd(conn.transport.send, EMPTY, plaintext));
	sent += frame.length;
	conn.socket.write(frame);
}

/** Next message. MAC errors and invalid lengths close the connection silently (SPEC 5.1). */
export async function recv(conn: SecureConn): Promise<Uint8Array> {
	const ct = await readFrame(conn.reader);
	try {
		const pt = decryptWithAd(conn.transport.recv, EMPTY, ct);
		conn.live = true;
		return pt;
	} catch {
		conn.socket.destroy();
		throw connectionError();
	}
}

export function close(conn: SecureConn): void {
	conn.socket.end();
}

/**
 * Opens a connection as initiator and exchanges HELLOs; `peerId` is set from the seed.
 * An invalid HELLO_R or a level that is too low is a connection error. In
 * profile pq the connection is rebuilt when a static key has to be exchanged first
 * (SPEC 4.1), at most twice. `signal` aborts the setup.
 */
export async function connectHello(address: Address | Opener, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<SecureConn> {
	let sendOwn = false;
	for (let attempt = 0; ; attempt++) {
		try {
			return await connectHelloOnce(address, cfg, local, timeoutMs, sendOwn, signal);
		} catch (e) {
			const retry = isAlligatorError(e, STATIC_KEY_FETCHED) || isAlligatorError(e, STATIC_KEY_WANTED);
			if (!retry || attempt >= 2) throw e;
			sendOwn = isAlligatorError(e, STATIC_KEY_WANTED);
		}
	}
}

/**
 * A single setup without rebuild. In profile pq it can fail with `static-key-fetched` or
 * `static-key-wanted`; a new setup then succeeds.
 */
export async function connectHelloOnce(address: Address | Opener, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, timeoutMs = HANDSHAKE_TIMEOUT_MS, sendOwn = false, signal?: AbortSignal): Promise<SecureConn> {
	const id = createIdentity(cfg.seed, cfg.profile);
	if (metadataLevel(local.features) > SUPPORTED_METADATA_LEVEL) throw alligatorError("hello", "metadata level not supported");
	const h: Hello = { ...local, peerId: id.peerId };
	let pq: PqInitiator | undefined;
	if (cfg.profile === "pq") pq = pqHelloI(cfg, id, h, kemRandom(cfg), sendOwn);
	// Fetch (kem-ct-r = null, 4.1): the connection carries no frames, token-refs would be wasted.
	if (pq && !h.kemStatic) h.tokenRefs = [];
	const { conn, hello } = await connect(address, cfg, encodeHello(h, true), timeoutMs, signal);
	try {
		const remote = decodeHello(hello, false, cfg.profile);
		// The responder reports the applied level; it must not be below our own.
		const l = metadataLevel(remote.features);
		if (l < metadataLevel(local.features) || l > SUPPORTED_METADATA_LEVEL) throw connectionError();
		if (pq) pqFinishInitiator(cfg, id, pq, remote, conn.transport);
		conn.remoteHello = remote;
		conn.remotePeerId = cfg.remote;
		conn.level = appliedLevel(local.features, remote.features);
		return conn;
	} catch (e) {
		conn.socket.destroy();
		if (isAlligatorError(e, STATIC_KEY_FETCHED) || isAlligatorError(e, STATIC_KEY_WANTED)) throw e;
		throw connectionError();
	}
}

/**
 * Handshake as responder with HELLO: check HELLO_I (format, profile, peer ID matches `rs`)
 * and send HELLO_R with the applied level. Every error makes the handshake fail
 * silently. `check` (optional) can additionally reject HELLO_I (throw).
 */
export async function acceptHello(socket: Socket, opts: AcceptOptions, local: Omit<Hello, "peerId">, check?: (h: Hello) => void): Promise<SecureConn> {
	let remote: Hello | undefined;
	let level = 0;
	let pq: PqResponse;
	const cfg = opts.handshake;
	const conn = await accept(socket, opts, (helloI, rs) => {
		const h = decodeHello(helloI, true, cfg.profile);
		if (peerIdProfile(h.peerId!) !== opts.handshake.profile) throw alligatorError("hello", "wrong profile");
		checkHelloI(h, rs);
		check?.(h);
		remote = h;
		level = appliedLevel(local.features, h.features);
		if (level > SUPPORTED_METADATA_LEVEL) throw alligatorError("hello", "metadata level not supported");
		const r: Hello = { ...local, features: withMetadataLevel(local.features, level) };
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
	return conn;
}
