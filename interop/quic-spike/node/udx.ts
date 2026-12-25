/**
 * UDX as a transport (PLANUNG QU4, "UDX: Versuch"), the counterpart of ../rust/src/udx.rs, which
 * says how a connection and its streams get their numbers.
 */
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { blake2s } from "../../../js/node_modules/@noble/hashes/blake2.js";
import { byteSocket } from "../../../js/src/bytesocket.ts";
import type { Profile } from "../../../js/src/identity.ts";
import { createCipherState, decryptWithAd, encryptWithAd } from "../../../js/src/noise.ts";
import { encodeFrame, recv, send, type SecureConn } from "../../../js/src/secure.ts";
import { initiate, respond, tcpLink, writeAll, type Call, type Link } from "./link.ts";

const PORT_OFFSET = 1000;
const READY = 256;
/** OPEN_ONE: all calls in the first stream, as over TCP. */
const [OPEN, OPENED, FAST, OPEN_ONE] = [1, 2, 3, 4];
const FAST_STREAM = 0xffff_ffff_ffff_ffffn;
const EMPTY = new Uint8Array();
const EMPTY_PAD = Uint8Array.of(0x82, 0x06, 0x40);

// the package has no types
type Stream = {
	id: number;
	destroyed: boolean;
	write: (b: Uint8Array) => boolean;
	end: () => void;
	destroy: () => void;
	pause: () => void;
	resume: () => void;
	on: (e: string, f: (...a: never[]) => void) => void;
	off: (e: string, f: (...a: never[]) => void) => void;
	once: (e: string, f: (...a: never[]) => void) => void;
	connect: (s: UdxSocket, remote: number, port: number, host: string) => void;
	read: () => Uint8Array | null;
};
type From = { host: string; port: number };
type UdxSocket = { bind: (port: number, host: string) => void; address: () => From; close: () => Promise<void>; trySend: (b: Uint8Array, port: number, host: string) => void; on: (e: "message", f: (m: Buffer, from: From) => void) => void };
type Udx = { createSocket: () => UdxSocket; createStream: (id: number) => Stream };
// only here: a node that does not use UDX must also run where the package has no program
const load = (): Udx => new (createRequire(import.meta.url)("udx-native"))();

/** A connection: numbers of the first stream on this side and on the other, keys of both directions. */
type Conn = { udx: Udx; socket: UdxSocket; peer: From; local: number; remote: number; sendKey: Uint8Array; recvKey: Uint8Array };

const u32 = (...n: number[]) => {
	const b = Buffer.alloc(4 * n.length);
	n.forEach((x, i) => b.writeUInt32BE(x >>> 0, 4 * i));
	return b;
};

/** As transport_stream_key in Rust and TransportStreamKey in Go. */
export function streamKey(k: Uint8Array, stream: bigint): Uint8Array {
	const id = Buffer.alloc(8);
	id.writeBigUInt64BE(stream);
	return blake2s(Buffer.concat([Buffer.from("alligator/2 stream"), id]), { key: k });
}

function connect(c: Pick<Conn, "udx" | "socket" | "peer" | "local" | "remote">, n: number): Stream {
	const s = c.udx.createStream((c.local + n) >>> 0);
	s.on("error", () => {}); // seen by whoever reads or writes
	s.connect(c.socket, (c.remote + n) >>> 0, c.peer.port, c.peer.host);
	return s;
}

/** Where the event `drain` of the sockets below comes from. */
export const drains = new WeakMap<Socket, Stream>();

/** The part of a Node socket that the handshake uses, on a stream of UDX. */
function asSocket(s: Stream): Socket {
	const state = { writableNeedDrain: false };
	const b = byteSocket({ write: (m) => void (state.writableNeedDrain = !s.write(m)), end: () => s.end(), destroy: () => s.destroy(), pause: () => s.pause(), resume: () => s.resume() });
	s.on("data", (m: Uint8Array) => b.push(m));
	s.on("end", () => b.pushEnd());
	s.on("close", () => b.pushEnd());
	s.on("drain", () => (state.writableNeedDrain = false));
	Object.defineProperty(b.socket, "writableNeedDrain", { get: () => state.writableNeedDrain });
	drains.set(b.socket, s);
	return b.socket;
}

/**
 * Gives the next bytes of a stream, undefined at its end. Not with `for await`: that ends only when
 * the stream is closed, so when this side has ended it as well.
 */
function chunks(s: Stream): () => Promise<Uint8Array | undefined> {
	let state: "open" | "ended" | "cut" = "open";
	let wake = () => {};
	s.on("readable", () => wake());
	s.on("end", () => {
		state = "ended";
		wake();
	});
	s.on("close", () => {
		if (state === "open") state = "cut";
		wake();
	});
	return async () => {
		for (;;) {
			const b = s.read();
			if (b) return b;
			if (state === "ended") return undefined;
			if (state === "cut") throw new Error("the stream was cut off");
			await new Promise<void>((r) => (wake = r));
		}
	};
}

/** Stream n of the connection, encrypted with its own keys. */
function call(c: Conn, n: number, s = connect(c, n)): Call {
	const out = createCipherState(streamKey(c.sendKey, BigInt(n)));
	const inward = createCipherState(streamKey(c.recvKey, BigInt(n)));
	const next = chunks(s);
	const parts: Uint8Array[] = [];
	let have = 0;
	/** The next bytes of the stream, undefined at its end. */
	const take = async (want: number): Promise<Buffer | undefined> => {
		while (have < want) {
			const value = await next();
			if (!value) {
				if (have || want !== 2) throw new Error("the stream was cut off");
				return undefined;
			}
			parts.push(value);
			have += value.length;
		}
		const all = parts.length === 1 ? Buffer.from(parts[0].buffer, parts[0].byteOffset, have) : Buffer.concat(parts);
		parts.length = 0;
		have -= want;
		if (have) parts.push(all.subarray(want));
		return all.subarray(0, want);
	};
	const write = (m: Uint8Array) => writeAll(s as never, encodeFrame(encryptWithAd(out, EMPTY, m)));
	return {
		send: write,
		last: async (m) => {
			await write(m);
			s.end();
		},
		closeSend: async () => s.end(),
		recv: async () => {
			const head = await take(2);
			if (!head) return undefined;
			return decryptWithAd(inward, EMPTY, (await take(head.readUInt16BE(0)))!);
		},
	};
}

const keys = (c: SecureConn) => ({ sendKey: c.transport.send.k!, recvKey: c.transport.recv.k! });

export async function dialUdx(host: string, port: number, profile: Profile, one: boolean): Promise<Link> {
	const udx = load();
	const socket = udx.createSocket();
	socket.bind(0, "0.0.0.0");
	const peer = { host, port: port + PORT_OFFSET };
	const local = randomInt(2 ** 32);
	let c: Conn | undefined;
	let fast: ((m: Uint8Array) => void) | undefined;
	const remote = await new Promise<number>((resolve) => {
		const ask = () => socket.trySend(Buffer.concat([Buffer.of(one ? OPEN_ONE : OPEN), u32(local)]), peer.port, host);
		const again = setInterval(ask, 150);
		socket.on("message", (m) => {
			if (m.length === 9 && m[0] === OPENED && m.readUInt32BE(1) === local) {
				clearInterval(again);
				resolve(m.readUInt32BE(5));
			} else if (c && fast && m.length > 9 && m[0] === FAST && m.readUInt32BE(1) === local) {
				const cs = { k: streamKey(c.recvKey, FAST_STREAM), n: BigInt(m.readUInt32BE(5)) };
				fast(decryptWithAd(cs, EMPTY, m.subarray(9)));
			}
		});
		ask();
	});
	const first = connect({ udx, socket, peer, local, remote }, 0);
	const control = await initiate(() => asSocket(first), profile);
	const close = async () => {
		const gone = once(first as never, "close");
		first.end();
		await Promise.race([gone, new Promise((r) => setTimeout(r, 500))]);
		first.destroy();
		await Promise.race([socket.close(), new Promise((r) => setTimeout(r, 500))]);
	};
	if (one) return { ...tcpLink(control), close, numbers: { client: local, server: remote } };
	// the other side has its streams ready
	if (Buffer.compare(await recv(control), EMPTY_PAD)) throw new Error("streams are not ready");
	c = { udx, socket, peer, local, remote, ...keys(control) };
	let next = 1;
	return {
		open: () => call(c, next++),
		onFast: (f) => (fast = f),
		numbers: { client: local, server: remote },
		close,
	};
}

/** Takes connections and gives each call to `serve`, with a function for datagrams. */
export function listenUdx(host: string, port: number, profile: Profile, serve: (c: Call, fast?: (m: Uint8Array) => void) => void): void {
	const udx = load();
	const socket = udx.createSocket();
	socket.bind(port + PORT_OFFSET, host);
	const known = new Map<string, number>();
	socket.on("message", (m, from) => {
		if (m.length !== 5 || (m[0] !== OPEN && m[0] !== OPEN_ONE)) return; // also late packets of streams that are gone
		const remote = m.readUInt32BE(1);
		const name = `${from.host} ${from.port} ${remote}`;
		let local = known.get(name);
		if (local === undefined) {
			local = (randomInt(4096) << 20) >>> 0; // room for a million streams
			known.set(name, local);
			const at = { udx, socket, peer: { host: from.host, port: from.port }, local, remote };
			const first = connect(at, 0);
			respond(asSocket(first), profile)
				.then((control) => {
					first.once("end", () => first.end());
					if (m[0] === OPEN_ONE) tcpLink(control, serve);
					else serveStreams({ ...at, ...keys(control) }, control, first, serve);
				})
				.catch(() => first.destroy());
		}
		socket.trySend(Buffer.concat([Buffer.of(OPENED), u32(remote, local)]), from.port, from.host);
	});
}

/** Keeps the next streams ready until the first stream ends. */
function serveStreams(c: Conn, control: SecureConn, first: Stream, serve: (c: Call, fast: (m: Uint8Array) => void) => void): void {
	const ready = new Set<Stream>();
	let next = 1;
	let sent = 0;
	const key = streamKey(c.sendKey, FAST_STREAM);
	const fast = (m: Uint8Array) => {
		const n = sent++;
		c.socket.trySend(Buffer.concat([Buffer.of(FAST), u32(c.remote, n), encryptWithAd({ k: key, n: BigInt(n) }, EMPTY, m)]), c.peer.port, c.peer.host);
	};
	const add = () => {
		const n = next++;
		const s = connect(c, n);
		ready.add(s);
		s.once("readable", () => {
			// the first bytes: only now the stream is used
			if (!ready.delete(s)) return;
			add();
			serve(call(c, n, s), fast);
		});
	};
	for (let i = 0; i < READY; i++) add();
	send(control, EMPTY_PAD);
	first.once("close", () => {
		for (const s of ready) s.destroy();
		ready.clear();
	});
}

/** Bytes as they are, without Noise, between two fixed ports and numbers. `serve` sends all back. */
export async function raw(own: From, peer: From, serve: boolean, data: Buffer): Promise<number> {
	const udx = load();
	const socket = udx.createSocket();
	socket.bind(own.port, own.host);
	const s = udx.createStream(serve ? 2 : 1);
	s.connect(socket, serve ? 1 : 2, peer.port, peer.host);
	const next = chunks(s);
	if (serve) {
		console.log(`listening ${own.host}:${own.port}`);
		for (let m; (m = await next()); ) await writeAll(s as never, m);
		s.end();
		await once(s as never, "close"); // the other side has it all
		return 0;
	}
	const late = setTimeout(() => {
		console.error("no answer within 20 s");
		process.exit(1);
	}, 20_000);
	const back: Uint8Array[] = [];
	const read = (async () => {
		for (let m; (m = await next()); ) back.push(m);
	})();
	for (let at = 0; at < data.length; at += 32768) await writeAll(s as never, data.subarray(at, at + 32768));
	s.end();
	await read;
	clearTimeout(late);
	const all = Buffer.concat(back);
	if (Buffer.compare(all, data)) throw new Error(`${all.length} of ${data.length} bytes came back, or wrong ones`);
	return all.length;
}
