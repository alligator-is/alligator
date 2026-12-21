/**
 * Transport über Byte-Streams (SPEC 3, 5, 9.2): 2-Byte-Längenpräfix vor jeder
 * Noise-Nachricht, Handshake mit Zeitgrenze, stilles Scheitern, MAC-Fehler schließen die
 * Verbindung. Zustände sind einfache Objekte, alles andere Funktionen.
 */
import { randomInt } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { isWireError, wireError } from "./errors.ts";
import { appliedLevel, checkHelloI, decodeHello, encodeHello, metadataLevel, SUPPORTED_METADATA_LEVEL, withMetadataLevel, type Hello } from "./hello.ts";
import { createIdentity, peerIdProfile, type PeerId } from "./identity.ts";
import { kemRandom, pqFinishInitiator, pqHelloI, pqHelloR, rekey, STATIC_KEY_FETCHED, STATIC_KEY_WANTED, type PqInitiator, type PqResponse } from "./pq.ts";
import { createInitiator, createResponder, decryptWithAd, encryptWithAd, readHandshake, remoteStatic, writeHandshake, type HandshakeConfig, type Transport } from "./noise.ts";

export const MAX_NOISE_MESSAGE = 65535;
/** Größter Klartext einer Transport-Nachricht (SPEC 5). */
export const MAX_PLAINTEXT = MAX_NOISE_MESSAGE - 16;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const MAX_FAILURE_DELAY_MS = 1_000;
/**
 * Noch nicht entschlüsselte Bytes, ab denen nicht mehr vom Socket gelesen wird. Klein
 * (wenige Nachrichten), damit das Byte-Budget der Aufrufschicht den Speicher wirklich
 * begrenzt (SPEC 6.5, 9.2).
 */
export const MAX_BUFFERED = 256 * 1024;
const EMPTY = new Uint8Array(0);

/** Liest Noise-Nachrichten mit Längenpräfix aus einem Socket. */
export type FrameReader = {
	socket: Socket;
	pending: Buffer;
	messages: Uint8Array[];
	buffered: number;
	waiters: Array<{ resolve: (m: Uint8Array) => void; reject: (e: Error) => void }>;
	error: Error | undefined;
};

/** Eine Verbindung nach dem Handshake. */
export type SecureConn = {
	socket: Socket;
	reader: FrameReader;
	transport: Transport;
	/** Statischer X25519-Schlüssel der Gegenseite. */
	remoteStatic: Uint8Array;
	/** Wahr auf der Seite, die die Verbindung aufgebaut hat. */
	initiator: boolean;
	/** Der Responder hat eine gültige Transport-Nachricht des Initiators erhalten (B7). */
	live: boolean;
	/** HELLO der Gegenseite und angewandte Metadaten-Stufe (nur nach connectHello/acceptHello). */
	remoteHello?: Hello;
	/** Peer-ID der Gegenseite (nach connectHello/acceptHello). */
	remotePeerId?: PeerId;
	level: number;
};

/**
 * Darf diese Seite eigene CALLs und NOTIFYs senden? Der Responder erst nach der ersten
 * gültigen Transport-Nachricht des Initiators, weil Nachricht 1 ein Replay sein kann (SPEC 4, B7).
 */
export function mayInitiate(conn: SecureConn): boolean {
	return conn.initiator || conn.live;
}

export type AcceptOptions = {
	handshake: HandshakeConfig;
	timeoutMs?: number;
	/** Längste Wartezeit vor dem stillen Schließen; 0 = keine. */
	failureDelayMs?: number;
};

/** Prüft HELLO_I und den statischen Schlüssel des Initiators und liefert HELLO_R. Wirft = still scheitern. */
export type Respond = (helloI: Uint8Array, remoteStatic: Uint8Array) => Uint8Array | Promise<Uint8Array>;

function connectionError() {
	return wireError("connection", "Verbindungsfehler");
}

/** Längenpräfix + Nachricht. */
export function encodeFrame(msg: Uint8Array): Uint8Array {
	if (msg.length === 0 || msg.length > MAX_NOISE_MESSAGE) throw wireError("frame-length", "ungültige Länge");
	const out = new Uint8Array(2 + msg.length);
	out[0] = msg.length >>> 8;
	out[1] = msg.length & 0xff;
	out.set(msg, 2);
	return out;
}

export function createFrameReader(socket: Socket): FrameReader {
	const r: FrameReader = { socket, pending: Buffer.alloc(0), messages: [], buffered: 0, waiters: [], error: undefined };
	socket.on("data", (chunk: Buffer) => onData(r, chunk));
	socket.on("end", () => fail(r, wireError("closed", "Verbindung geschlossen")));
	socket.on("close", () => fail(r, wireError("closed", "Verbindung geschlossen")));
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

/** Nächste Noise-Nachricht. */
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
			reject(wireError("handshake", "Handshake gescheitert"));
		};
		timer = setTimeout(fail, ms);
		// Abbruch von außen (z. B. ein anderer Versuch hat gewonnen): Socket sofort schließen
		if (signal?.aborted) fail();
		onAbort = fail;
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([p, t]).finally(() => {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	});
}

/** Ziel einer Verbindung: TCP oder lokal (Named Pipe bzw. Unix-Socket, SPEC 11.1). */
export type Address = { host: string; port: number; family?: 4 | 6 } | { path: string };

/** Baut eine Verbindung als Initiator auf und liefert HELLO_R der Gegenseite. `signal` bricht den Aufbau ab. */
export async function connect(address: Address, cfg: HandshakeConfig, hello: Uint8Array, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<{ conn: SecureConn; hello: Uint8Array }> {
	const socket = "path" in address ? netConnect({ path: address.path }) : netConnect({ host: address.host, port: address.port, noDelay: true, ...(address.family ? { family: address.family } : {}) });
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
	const m2 = await readFrame(reader).catch(() => {
		throw wireError("handshake", "Handshake gescheitert");
	});
	const r = readHandshake(hs, m2);
	return { conn: { socket, reader, transport: r.transport!, remoteStatic: remoteStatic(hs)!, initiator: true, live: true, level: 0 }, hello: r.payload };
}

/** Handshake als Responder. Scheitert er, wird nach zufälliger Wartezeit still geschlossen (SPEC 4). */
export async function accept(socket: Socket, opts: AcceptOptions, respond: Respond): Promise<SecureConn> {
	socket.setNoDelay(true);
	const reader = createFrameReader(socket);
	try {
		return await withTimeout(respondHandshake(socket, reader, opts.handshake, respond), opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS, socket);
	} catch {
		const max = opts.failureDelayMs ?? MAX_FAILURE_DELAY_MS;
		if (max > 0) await new Promise((r) => setTimeout(r, randomInt(max)));
		socket.destroy();
		throw wireError("handshake", "Handshake gescheitert");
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

/** Verschlüsselt einen Klartext (höchstens 65519 Byte) und sendet ihn. */
export function send(conn: SecureConn, plaintext: Uint8Array): void {
	if (plaintext.length > MAX_PLAINTEXT) throw wireError("message-too-large", "Klartext größer als 65519 Byte");
	conn.socket.write(encodeFrame(encryptWithAd(conn.transport.send, EMPTY, plaintext)));
}

/** Nächste Nachricht. MAC-Fehler und ungültige Längen schließen die Verbindung still (SPEC 5.1). */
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
 * Baut eine Verbindung als Initiator auf und tauscht HELLOs aus; `peerId` wird aus dem Seed
 * gesetzt. Ein ungültiges HELLO_R oder eine zu niedrige Stufe ist ein Verbindungsfehler. Im
 * Profil pq wird neu aufgebaut, wenn erst ein statischer Schlüssel ausgetauscht werden muss
 * (SPEC 4.1), höchstens zweimal. `signal` bricht den Aufbau ab.
 */
export async function connectHello(address: Address, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<SecureConn> {
	let sendOwn = false;
	for (let attempt = 0; ; attempt++) {
		try {
			return await connectHelloOnce(address, cfg, local, timeoutMs, sendOwn, signal);
		} catch (e) {
			const retry = isWireError(e, STATIC_KEY_FETCHED) || isWireError(e, STATIC_KEY_WANTED);
			if (!retry || attempt >= 2) throw e;
			sendOwn = isWireError(e, STATIC_KEY_WANTED);
		}
	}
}

/**
 * Ein einzelner Aufbau ohne Neuaufbau. Im Profil pq kann er mit `static-key-fetched` oder
 * `static-key-wanted` scheitern; dann gelingt ein neuer Aufbau.
 */
export async function connectHelloOnce(address: Address, cfg: HandshakeConfig, local: Omit<Hello, "peerId">, timeoutMs = HANDSHAKE_TIMEOUT_MS, sendOwn = false, signal?: AbortSignal): Promise<SecureConn> {
	const id = createIdentity(cfg.seed, cfg.profile);
	if (metadataLevel(local.features) > SUPPORTED_METADATA_LEVEL) throw wireError("hello", "Metadaten-Stufe nicht unterstützt");
	const h: Hello = { ...local, peerId: id.peerId };
	let pq: PqInitiator | undefined;
	if (cfg.profile === "pq") pq = pqHelloI(cfg, id, h, kemRandom(cfg), sendOwn);
	// Abruf (kem-ct-r = null, 4.1): Die Verbindung trägt keine Frames, token-refs wären umsonst.
	if (pq && !h.kemStatic) h.tokenRefs = [];
	const { conn, hello } = await connect(address, cfg, encodeHello(h, true), timeoutMs, signal);
	try {
		const remote = decodeHello(hello, false, cfg.profile);
		// Der Responder meldet die angewandte Stufe; sie darf nicht unter der eigenen liegen.
		const l = metadataLevel(remote.features);
		if (l < metadataLevel(local.features) || l > SUPPORTED_METADATA_LEVEL) throw connectionError();
		if (pq) pqFinishInitiator(cfg, id, pq, remote, conn.transport);
		conn.remoteHello = remote;
		conn.remotePeerId = cfg.remote;
		conn.level = appliedLevel(local.features, remote.features);
		return conn;
	} catch (e) {
		conn.socket.destroy();
		if (isWireError(e, STATIC_KEY_FETCHED) || isWireError(e, STATIC_KEY_WANTED)) throw e;
		throw connectionError();
	}
}

/**
 * Handshake als Responder mit HELLO: HELLO_I prüfen (Format, Profil, Peer-ID passt zu `rs`)
 * und HELLO_R mit der angewandten Stufe senden. Jeder Fehler lässt den Handshake still
 * scheitern. `check` (optional) kann HELLO_I zusätzlich ablehnen (werfen).
 */
export async function acceptHello(socket: Socket, opts: AcceptOptions, local: Omit<Hello, "peerId">, check?: (h: Hello) => void): Promise<SecureConn> {
	let remote: Hello | undefined;
	let level = 0;
	let pq: PqResponse;
	const cfg = opts.handshake;
	const conn = await accept(socket, opts, (helloI, rs) => {
		const h = decodeHello(helloI, true, cfg.profile);
		if (peerIdProfile(h.peerId!) !== opts.handshake.profile) throw wireError("hello", "falsches Profil");
		checkHelloI(h, rs);
		check?.(h);
		remote = h;
		level = appliedLevel(local.features, h.features);
		if (level > SUPPORTED_METADATA_LEVEL) throw wireError("hello", "Metadaten-Stufe nicht unterstützt");
		const r: Hello = { ...local, features: withMetadataLevel(local.features, level) };
		if (cfg.profile === "pq") pq = pqHelloR(cfg, createIdentity(cfg.seed, "pq"), h, r, kemRandom(cfg));
		return encodeHello(r, false);
	});
	if (cfg.profile === "pq") {
		if (!pq) {
			// Nur Austausch eines statischen Schlüssels: keine Frames, sofort schließen (4.1).
			conn.socket.end();
			throw wireError("handshake", "nur Austausch eines statischen Schlüssels");
		}
		rekey(conn.transport, false, pq.ssE, pq.ssR, pq.ssI);
	}
	conn.remoteHello = remote;
	conn.remotePeerId = remote?.peerId;
	conn.level = level;
	return conn;
}
