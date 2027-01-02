/**
 * Secure connection without Node (SPEC 3, 5): 2-byte length prefix before every Noise message,
 * the initiator's handshake with HELLO over any byte stream, sending and receiving. The part of
 * the transport the browser needs as well (WS21); TCP, the responder and its silent failure
 * stay in transport.ts. The socket is anything that behaves like a Node socket in the few
 * points used here (`write`, `end`, `destroy`, `pause`/`resume`, events `data`, `end`, `close`,
 * `error`).
 */
import type { Socket } from "node:net";
import { type ByteQueue, dropBytes, newByteQueue, peekBytes, pushBytes, queuedBytes } from "./bytes.ts";
import { isAlligatorError, alligatorError, RELAY_ERROR } from "./errors.ts";
import { appliedLevel, decodeHello, encodeHello, metadataLevel, type Hello } from "./hello.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { kemRandom, pqFinishInitiator, pqHelloI, STATIC_KEY_FETCHED, STATIC_KEY_HASH, STATIC_KEY_WANTED, type PqInitiator } from "./pq.ts";
import { createInitiator, decryptWithAd, encryptWithAd, endTransport, readHandshake, remoteStatic, writeHandshake, type HandshakeConfig, type Transport } from "./noise.ts";

/** Largest Noise message in bytes, the limit of the 2-byte length prefix (SPEC 3). */
export const MAX_NOISE_MESSAGE = 65535;
/** Largest plaintext of a transport message (SPEC 5). */
export const MAX_PLAINTEXT = MAX_NOISE_MESSAGE - 16;
/** Longest duration of a handshake including the HELLOs (SPEC 9.2). */
export const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Longest random wait of the responder before it closes silently after a failed handshake (SPEC 4). */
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
	pending: ByteQueue;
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
	/** That first message, already read by {@link awaitPeer}: `recv` gives it out next. */
	first?: Uint8Array;
	/** HELLO of the remote side and applied metadata level (only after connectHello/acceptHello). */
	remoteHello?: Hello;
	/** Peer ID of the remote side (after connectHello/acceptHello). */
	remotePeerId?: PeerId;
	/** At the accepting side: the features it has named in its own HELLO. */
	named?: bigint;
	/** The own token-refs in its own HELLO. */
	told?: Uint8Array[];
	level: number;
	/** Of a node: did it come about with an `appKey` that has been replaced by now (2.6)? */
	oldKey?: boolean;
	/** Its keys are gone, see {@link destroy}. */
	over?: boolean;
};

/**
 * May this side send its own CALLs and NOTIFYs? The responder only after the first
 * valid transport message from the initiator, because message 1 may be a replay (SPEC 4, B7).
 */
export function mayInitiate(conn: SecureConn): boolean {
	return conn.initiator || conn.live;
}

/** Opens the byte stream of one attempt and runs the handshake as initiator; returns HELLO_R. */
export type Dial = (cfg: HandshakeConfig, hello: Uint8Array, timeoutMs: number, signal?: AbortSignal) => Promise<{ conn: SecureConn; hello: Uint8Array }>;

/** The error of a failed connection (MAC error, invalid length, broken transport, SPEC 5.1). */
export function connectionError() {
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

/**
 * Starts reading length-prefixed Noise messages from the socket. A length of 0 is an error; whoever reads
 * closes the socket, during the handshake as late as for any other error (SPEC 4). Above `MAX_BUFFERED`
 * unread bytes the socket is paused.
 */
export function createFrameReader(socket: Socket): FrameReader {
	const r: FrameReader = { socket, pending: newByteQueue(), messages: [], buffered: 0, waiters: [], error: undefined };
	socket.on("data", (chunk: Uint8Array) => onData(r, chunk));
	socket.on("end", () => fail(r, alligatorError("closed", "connection closed")));
	socket.on("close", () => fail(r, alligatorError("closed", "connection closed")));
	socket.on("error", (e) => fail(r, e));
	return r;
}

function onData(r: FrameReader, chunk: Uint8Array): void {
	if (r.error) return;
	pushBytes(r.pending, chunk);
	while (queuedBytes(r.pending) >= 2) {
		const p = peekBytes(r.pending);
		const n = (p[0]! << 8) | p[1]!;
		if (n === 0) {
			r.pending = newByteQueue();
			fail(r, connectionError());
			return;
		}
		if (p.length < 2 + n) break;
		const msg = new Uint8Array(p.subarray(2, 2 + n));
		dropBytes(r.pending, 2 + n);
		const w = r.waiters.shift();
		if (w) w.resolve(msg);
		else {
			r.messages.push(msg);
			r.buffered += n;
		}
	}
	if (r.buffered + queuedBytes(r.pending) > MAX_BUFFERED) r.socket.pause();
}

/** Reads nothing more: a handshake that has failed is not to go on while its socket still waits to be closed. */
export function stopReader(r: FrameReader): void {
	fail(r, connectionError());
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
		if (r.socket.isPaused() && r.buffered + queuedBytes(r.pending) <= MAX_BUFFERED) r.socket.resume();
		return Promise.resolve(m);
	}
	if (r.error) return Promise.reject(r.error);
	return new Promise((resolve, reject) => r.waiters.push({ resolve, reject }));
}

/**
 * Waits for `p` at most `ms` and until `signal` aborts; otherwise throws `handshake`. The caller closes the
 * socket: who dials at once, who accepts after a random time (SPEC 4).
 */
export function withTimeout<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const t = new Promise<never>((_, reject) => {
		const fail = () => reject(alligatorError("handshake", "handshake failed"));
		timer = setTimeout(fail, ms);
		// aborted from outside, e.g. another attempt won
		if (signal?.aborted) fail();
		onAbort = fail;
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([p, t]).finally(() => {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	});
}

/** Any other byte stream (e.g. over a relay, 12.3): `open` is called once per attempt. */
export type Opener = { open: () => Socket };

/** Handshake as initiator over a byte stream from `o` (relay, WebSocket); `signal` aborts the setup. */
export async function connectOpener(o: Opener, cfg: HandshakeConfig, hello: Uint8Array, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<{ conn: SecureConn; hello: Uint8Array }> {
	const socket = o.open();
	const reader = createFrameReader(socket);
	try {
		return await withTimeout(initiate(socket, reader, Promise.resolve(), cfg, hello), timeoutMs, signal);
	} catch (e) {
		socket.destroy();
		throw e;
	}
}

/**
 * Runs the Noise handshake as initiator once `opened` resolves: sends message 1 with
 * `hello`, reads message 2. Returns the connection and the responder's HELLO payload.
 */
export async function initiate(socket: Socket, reader: FrameReader, opened: Promise<void>, cfg: HandshakeConfig, hello: Uint8Array) {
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

let sent = 0;

/** Bytes this process has sent over all secure connections (for `node.load.*`, PLANUNG L12). */
export function bytesSent(): number {
	return sent;
}

/** Encrypts a plaintext (at most 65519 bytes) and sends it; `written` runs once the transport has taken it. */
export function send(conn: SecureConn, plaintext: Uint8Array, written?: () => void): void {
	if (plaintext.length > MAX_PLAINTEXT) throw alligatorError("message-too-large", "plaintext larger than 65519 bytes");
	const frame = encodeFrame(encryptWithAd(conn.transport.send, EMPTY, plaintext));
	sent += frame.length;
	conn.socket.write(frame, written);
}

/** Next message. MAC errors and invalid lengths close the connection silently (SPEC 5.1). */
export async function recv(conn: SecureConn): Promise<Uint8Array> {
	const { first } = conn;
	if (first) {
		delete conn.first;
		return first;
	}
	const ct = await readFrame(conn.reader).catch((e: unknown) => {
		if (isAlligatorError(e, "connection")) destroy(conn);
		throw e;
	});
	if (conn.over) throw alligatorError("closed", "connection closed"); // meanwhile, by this side
	try {
		const pt = decryptWithAd(conn.transport.recv, EMPTY, ct);
		conn.live = true;
		return pt;
	} catch {
		destroy(conn);
		throw connectionError();
	}
}

/**
 * At the accepting side: waits until the peer has proven with a first valid message that it is there, and
 * keeps this message for {@link recv}. Before that the handshake may be the replay of an old message 1, and
 * the connection must not count for anything (SPEC 4, 5.2). Not there within `ms`: throws, and the socket
 * is closed.
 */
export async function awaitPeer(conn: SecureConn, ms: number): Promise<void> {
	try {
		conn.first = await withTimeout(recv(conn), ms);
	} catch (e) {
		destroy(conn);
		throw e;
	}
}

/** Ends the connection at once and overwrites its keys (SPEC 5.1). */
export function destroy(conn: SecureConn): void {
	conn.over = true;
	conn.socket.destroy();
	endTransport(conn.transport);
}

/** Ends the connection (closes the sending side of the socket). */
export function close(conn: SecureConn): void {
	conn.socket.end();
}

/**
 * Opens a connection as initiator and exchanges HELLOs; `peerId` is set from the seed.
 * An invalid HELLO_R or a level that is too low is a connection error. In
 * profile pq the connection is rebuilt when a static key has to be exchanged first
 * (SPEC 4.1), at most twice. If the fetched key does not fit the peer ID, it fails with
 * `static-key-hash`: the peer ID is wrong. `signal` aborts the setup.
 */
export async function connectHelloVia(dial: Dial, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<SecureConn> {
	let sendOwn = false;
	for (let attempt = 0; ; attempt++) {
		try {
			return await connectHelloOnceVia(dial, cfg, local, timeoutMs, sendOwn, signal);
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
export async function connectHelloOnceVia(dial: Dial, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, timeoutMs = HANDSHAKE_TIMEOUT_MS, sendOwn = false, signal?: AbortSignal): Promise<SecureConn> {
	const id = createIdentity(cfg.seed, cfg.profile);
	const own = metadataLevel(local.features);
	const h: Hello = { ...local, peerId: id.peerId };
	let pq: PqInitiator | undefined;
	if (cfg.profile === "pq") pq = pqHelloI(cfg, id, h, kemRandom(cfg), sendOwn);
	// Fetch (kem-ct-r = null, 4.1): the connection carries no frames, token-refs would be wasted.
	if (pq && !h.kemStatic) h.tokenRefs = [];
	const { conn, hello } = await dial(cfg, encodeHello(h, true), timeoutMs, signal);
	try {
		const remote = decodeHello(hello, false, cfg.profile);
		// The responder reports the applied level; it must not be below our own.
		if (metadataLevel(remote.features) < own) throw connectionError();
		if (pq) pqFinishInitiator(cfg, id, pq, remote, conn.transport);
		conn.remoteHello = remote;
		conn.remotePeerId = cfg.remote;
		conn.told = h.tokenRefs;
		conn.level = appliedLevel(local.features, remote.features);
		return conn;
	} catch (e) {
		destroy(conn);
		if ([STATIC_KEY_FETCHED, STATIC_KEY_WANTED, STATIC_KEY_HASH].some((c) => isAlligatorError(e, c))) throw e;
		throw connectionError();
	}
}

/** One connection attempt; `signal` aborts it. */
export type Attempt = (signal: AbortSignal) => Promise<SecureConn>;

/**
 * Of two failed attempts the error that explains more: a wrong peer ID, then what a relay said
 * (PLANUNG RF6), then an address that did not answer; of equal ones the later.
 */
export function tellingError(before: unknown, e: unknown): unknown {
	const says = (x: unknown) => (isAlligatorError(x, STATIC_KEY_HASH) ? 2 : isAlligatorError(x, RELAY_ERROR) ? 1 : 0);
	return says(e) >= says(before) ? e : before;
}

/**
 * Happy Eyeballs (SPEC 2) over attempts in their order: attempt i starts `delayMs` after
 * attempt i−1 or immediately when all running ones have failed. The first complete handshake
 * wins; the remaining attempts are aborted immediately, later winners closed. `signal` aborts
 * all attempts.
 */
export function raceAttempts(targets: Attempt[], delayMs: number, signal?: AbortSignal): Promise<SecureConn> {
	// One controller for all attempts: win, failure of all, or abort from outside
	const ac = new AbortController();
	const onAbort = () => ac.abort();
	if (signal?.aborted) ac.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	return new Promise<SecureConn>((resolve, reject) => {
		let next = 0;
		let running = 0;
		let done = false;
		let lastErr: unknown;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const start = () => {
			clearTimeout(timer);
			if (done || next >= targets.length) return;
			const t = targets[next++]!;
			running++;
			t(ac.signal).then(
				(sc) => {
					running--;
					if (done) return close(sc);
					done = true;
					clearTimeout(timer);
					ac.abort(); // abort remaining attempts immediately
					resolve(sc);
				},
				(e: unknown) => {
					running--;
					lastErr = tellingError(lastErr, e);
					if (done) return;
					if (next < targets.length) start();
					else if (running === 0) {
						done = true;
						reject(lastErr);
					}
				},
			);
			if (next < targets.length) timer = setTimeout(start, delayMs);
		};
		ac.signal.addEventListener("abort", () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			reject(alligatorError("handshake", "connection setup aborted"));
		});
		start();
	}).finally(() => signal?.removeEventListener("abort", onAbort));
}
