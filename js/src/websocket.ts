/**
 * WebSocket transport (SPEC 3.1, PLANUNG WS6–WS17): an own subset of RFC 6455 on
 * `node:net` and `node:tls`, without a third-party package. One Noise message per binary
 * message; the adapter from `message.ts` shows it to handshake and call layer as a byte
 * stream with 2-byte lengths.
 *
 * Server: `serveWs` (one HTTP upgrade per TCP connection, Origin, trusted proxies, limits
 * from 9.2, optional TLS). Client: `wsOpener` (dials `/ws` and `/tls/ws`, checks the
 * certificate against the system store).
 */
import { createHash, randomBytes, randomFillSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { BlockList, connect as netConnect, createServer, isIP, isIPv4, type Server, type Socket } from "node:net";
import { connect as tlsConnect, createServer as createTlsServer, getCACertificates } from "node:tls";
import { type ByteQueue, dropBytes, newByteQueue, peekBytes, pushBytes, queuedBytes } from "./bytes.ts";
import { alligatorError } from "./errors.ts";
import { admitOrClose, createGate, DEFAULT_LIMITS, plainIp, releaseConn, serveAdmitted, sweepListener, type NodeConfig } from "./limits.ts";
import { messageSocket, type MessageAddress, type MessageEvents, type MessageLink } from "./message.ts";
import type { WsTarget } from "./multiaddr.ts";
import { connectProxy, proxyFor, type ProxySetting } from "./proxy.ts";
import type { Service } from "./rpc.ts";
import { HANDSHAKE_TIMEOUT_MS, KEEPALIVE_IDLE_MS, MAX_NOISE_MESSAGE, type Opener } from "./transport.ts";

/** Largest HTTP head of the upgrade (request and response) in bytes. */
export const WS_MAX_HEAD = 8192;
/** Largest number of lines in the HTTP head (with the request or status line). */
export const WS_MAX_HEAD_LINES = 64;
/** Without received bytes for this long a side sends a ping (3.1). */
export const WS_PING_IDLE_MS = 30_000;
/** After the ping: without received bytes for this long the side closes (3.1). */
export const WS_PING_DEAD_MS = 30_000;
/** More pings per second than this are a connection error (3.1). */
export const WS_MAX_PINGS_PER_S = 10;

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** Shorter times for tests. */
export type WsTimers = { idleMs?: number; deadMs?: number };

/** `Sec-WebSocket-Accept` for a key: Base64 of SHA-1 of key and GUID (RFC 6455 4.2.2). */
export function wsAcceptKey(key: string): string {
	return createHash("sha1")
		.update(key + GUID)
		.digest("base64");
}

/** One frame with FIN; from the client masked with a random key (WS7). */
export function encodeWsFrame(opcode: number, payload: Uint8Array, mask: boolean): Buffer {
	const n = payload.length;
	const head = n < 126 ? 2 : n <= 0xffff ? 4 : 10;
	const b = Buffer.allocUnsafe(head + (mask ? 4 : 0) + n);
	b[0] = 0x80 | opcode;
	if (n < 126) b[1] = n;
	else if (n <= 0xffff) {
		b[1] = 126;
		b.writeUInt16BE(n, 2);
	} else {
		b[1] = 127;
		b.writeBigUInt64BE(BigInt(n), 2);
	}
	if (!mask) {
		b.set(payload, head);
		return b;
	}
	b[1]! |= 0x80;
	const key = randomFillSync(Buffer.allocUnsafe(4));
	key.copy(b, head);
	const off = head + 4;
	for (let i = 0; i < n; i++) b[off + i] = payload[i]! ^ key[i & 3]!;
	return b;
}

function wsError(): Error {
	return alligatorError("connection", "connection error");
}

/** What the frame parser reports. */
type ParserEvents = {
	message: (m: Uint8Array) => void;
	ping: (payload: Uint8Array) => void;
	pong: () => void;
	close: () => void;
};

/**
 * Frames to messages (WS6, WS7): binary messages of 1 to 65535 bytes, also split into
 * continuation frames with control frames in between; everything else is a connection
 * error (thrown by `feed`). `server`: frames must be masked, otherwise must not be.
 */
export function createWsParser(server: boolean, on: ParserEvents): (chunk: Buffer) => void {
	const queue = newByteQueue();
	// message in continuation frames: only its bytes, a part without any must not cost memory
	let parts: ByteQueue | undefined;
	return (chunk) => {
		pushBytes(queue, chunk);
		for (;;) {
			const buf = peekBytes(queue);
			if (buf.length < 2) return;
			const b0 = buf[0]!;
			const b1 = buf[1]!;
			const fin = (b0 & 0x80) !== 0;
			const op = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			if (b0 & 0x70 || masked !== server) throw wsError();
			let len = b1 & 0x7f;
			let off = 2;
			if (len === 126) {
				if (buf.length < 4) return;
				len = (buf[2]! << 8) | buf[3]!;
				if (len < 126) throw wsError(); // not minimal
				off = 4;
			} else if (len === 127) throw wsError(); // more than 65535 bytes or not minimal
			const control = op >= 0x8;
			if (control && (!fin || len > 125)) throw wsError();
			if (!control && op !== OP_BINARY && op !== OP_CONT) throw wsError(); // text, unknown
			if (op > OP_PONG || (control && op !== OP_CLOSE && op !== OP_PING && op !== OP_PONG)) throw wsError();
			if (!control && (parts ? queuedBytes(parts) : 0) + len > MAX_NOISE_MESSAGE) throw wsError();
			const keyOff = off;
			if (masked) off += 4;
			if (buf.length < off + len) return;
			const payload = Buffer.from(buf.subarray(off, off + len));
			if (masked) for (let i = 0; i < len; i++) payload[i]! ^= buf[keyOff + (i & 3)]!;
			dropBytes(queue, off + len);
			if (op === OP_PING) on.ping(payload);
			else if (op === OP_PONG) on.pong();
			else if (op === OP_CLOSE) {
				if (len === 1) throw wsError();
				on.close();
				return; // nothing after Close (RFC 6455 5.5.1)
			} else {
				if ((op === OP_BINARY) === (parts !== undefined)) throw wsError(); // new message inside one, or continuation without one
				if (!fin) {
					pushBytes((parts ??= newByteQueue()), payload);
					continue;
				}
				if (parts) pushBytes(parts, payload);
				const m = parts ? peekBytes(parts) : payload;
				parts = undefined;
				if (m.length === 0) throw wsError();
				on.message(m);
			}
		}
	};
}

/**
 * The message link over an upgraded socket (WS6, WS12–WS14): sending, ping after silence,
 * closing with Close frames, backpressure through the socket. `rest` are bytes that came
 * after the HTTP head.
 */
export function wsLink(socket: Socket, server: boolean, ev: MessageEvents, rest: Buffer, timers: WsTimers = {}): MessageLink {
	const idleMs = timers.idleMs ?? WS_PING_IDLE_MS;
	const deadMs = timers.deadMs ?? WS_PING_DEAD_MS;
	let sentClose = false;
	let gotClose = false;
	let failed = false;
	let last = Date.now();
	let pinged = false;
	let pings = { start: 0, n: 0 };
	let timer: NodeJS.Timeout | undefined;
	const frame = (op: number, p: Uint8Array) => encodeWsFrame(op, p, !server);
	const fail = (e: Error = wsError()) => {
		if (failed) return;
		failed = true;
		clearTimeout(timer);
		socket.destroy();
		ev.error(e);
	};
	const finish = () => {
		clearTimeout(timer);
		socket.end();
	};
	// Liveness (WS12): ping after idleMs of silence, close after another deadMs
	const watch = () => {
		const now = Date.now();
		if (pinged && now - last >= idleMs + deadMs) return fail();
		if (!pinged && now - last >= idleMs) {
			pinged = true;
			if (!sentClose) socket.write(frame(OP_PING, new Uint8Array(0)));
			timer = setTimeout(watch, deadMs).unref();
			return;
		}
		timer = setTimeout(watch, (pinged ? last + idleMs + deadMs : last + idleMs) - now).unref();
	};
	timer = setTimeout(watch, idleMs).unref();
	const feed = createWsParser(server, {
		message: (m) => {
			if (!gotClose) ev.message(m);
		},
		ping: (p) => {
			const now = Date.now();
			if (now - pings.start >= 1000) pings = { start: now, n: 0 };
			if (++pings.n > WS_MAX_PINGS_PER_S) throw wsError();
			if (!sentClose) socket.write(frame(OP_PONG, p));
		},
		pong: () => {},
		close: () => {
			gotClose = true;
			ev.end();
			if (sentClose) finish();
		},
	});
	const onData = (chunk: Buffer) => {
		last = Date.now();
		pinged = false;
		if (gotClose) return fail(); // nothing after Close
		try {
			feed(chunk);
		} catch (e) {
			fail(e as Error);
		}
	};
	socket.on("data", onData);
	socket.on("end", () => {
		if (!gotClose) fail(); // TCP closed without Close frame
	});
	socket.on("error", () => fail());
	socket.on("close", () => {
		clearTimeout(timer);
		if (!gotClose || !sentClose) fail();
	});
	if (rest.length) queueMicrotask(() => onData(rest));
	return {
		send: (msg) => {
			if (failed || sentClose) return Promise.reject(wsError());
			if (socket.write(frame(OP_BINARY, msg))) return;
			return new Promise<void>((resolve, reject) => {
				const done = () => {
					socket.off("drain", done);
					socket.off("close", done);
					if (failed) reject(wsError());
					else resolve();
				};
				socket.once("drain", done);
				socket.once("close", done);
			});
		},
		end: () => {
			if (sentClose || failed) return;
			sentClose = true;
			socket.write(frame(OP_CLOSE, Uint8Array.of(0x03, 0xe8))); // 1000
			if (gotClose) finish();
		},
		destroy: () => {
			failed = true;
			clearTimeout(timer);
			socket.destroy();
		},
		pause: () => socket.pause(),
		resume: () => socket.resume(),
	};
}

// ---------------------------------------------------------------------------
// HTTP head of the upgrade

/** HTTP head: first line, headers (names in lower case) and the bytes after it. */
export type Head = { line: string; headers: Map<string, string[]>; rest: Buffer };

/**
 * Reads the HTTP head from `socket` (at most 8 KB and 64 lines). Resolves with `undefined`
 * if it is too large or broken.
 */
export function readHead(socket: Socket): Promise<Head | undefined> {
	return new Promise((resolve) => {
		let buf: Buffer = Buffer.alloc(0);
		const done = (h: Head | undefined) => {
			socket.off("data", onData);
			socket.off("close", onClose);
			socket.pause();
			resolve(h);
		};
		const onClose = () => done(undefined);
		const onData = (chunk: Buffer) => {
			buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
			const end = buf.indexOf("\r\n\r\n");
			if (end < 0) {
				if (buf.length > WS_MAX_HEAD) done(undefined);
				return;
			}
			if (end + 4 > WS_MAX_HEAD) return done(undefined);
			const lines = buf.subarray(0, end).toString("latin1").split("\r\n");
			if (lines.length > WS_MAX_HEAD_LINES) return done(undefined);
			const headers = new Map<string, string[]>();
			for (const l of lines.slice(1)) {
				const i = l.indexOf(":");
				if (i <= 0 || /[\s]/.test(l.slice(0, i))) return done(undefined); // also folded lines
				const k = l.slice(0, i).toLowerCase();
				headers.set(k, [...(headers.get(k) ?? []), l.slice(i + 1).trim()]);
			}
			done({ line: lines[0]!, headers, rest: buf.subarray(end + 4) });
		};
		socket.on("data", onData);
		socket.on("close", onClose);
		socket.resume();
	});
}

/** The only value of a header; undefined if missing, null if it appears more than once. */
function one(h: Head, name: string): string | undefined | null {
	const v = h.headers.get(name);
	return v === undefined ? undefined : v.length === 1 ? v[0]! : null;
}

/** Comma-separated tokens of a header, lower case. */
function tokens(h: Head, name: string): string[] {
	return (h.headers.get(name) ?? []).flatMap((v) => v.split(",")).map((t) => t.trim().toLowerCase());
}

const STATUS: Record<number, string> = { 400: "Bad Request", 403: "Forbidden", 404: "Not Found" };

/** Short answer without a hint at Alligator, then close (WS9). */
function refuse(socket: Socket, status: number): void {
	// keep reading for a moment: unread bytes would make the close a reset and lose the answer
	socket.on("data", () => {});
	socket.resume();
	socket.end(`HTTP/1.1 ${status} ${STATUS[status]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
	setTimeout(() => socket.destroy(), 1000).unref();
}

/** Checks the upgrade request (WS9, WS11); a status code or the key. */
export function checkUpgrade(h: Head, path: string | undefined, origins: string[]): number | string {
	const m = /^([A-Z]+) (\S+) (HTTP\/\d\.\d)$/.exec(h.line);
	if (!m || m[1] !== "GET" || m[3] !== "HTTP/1.1") return 400;
	const target = m[2]!;
	if (!target.startsWith("/")) return 400;
	const p = target.split("?")[0]!;
	if (path !== undefined && p !== path) return 404;
	if (one(h, "upgrade")?.toLowerCase() !== "websocket") return 404;
	const key = one(h, "sec-websocket-key");
	if (!one(h, "host") || !tokens(h, "connection").includes("upgrade") || one(h, "sec-websocket-version") !== "13") return 400;
	if (typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key, "base64").length !== 16) return 400;
	const len = one(h, "content-length");
	if (h.headers.has("transfer-encoding") || (len !== undefined && len !== "0") || h.rest.length > 0) return 400;
	const origin = one(h, "origin");
	if (origin === null) return 400;
	if (origin !== undefined && !origins.includes("*") && !origins.includes(origin)) return 403;
	return key;
}

/**
 * Address of the client behind a trusted proxy (WS15): the last entry of `Forwarded: for=` or
 * `X-Forwarded-For`. A proxy sets one of them and may pass on the other as the client sent it: if both are
 * there, they have to name the same address. Otherwise, or if one holds no IP, undefined: the address of
 * the proxy counts.
 */
export function forwardedFor(h: Head): string | undefined {
	const strip = (v: string | undefined) => {
		let x = (v ?? "").trim().replace(/^"|"$/g, "");
		if (x.startsWith("[")) x = x.slice(1, x.indexOf("]"));
		else if (isIPv4(x.split(":")[0]!) && x.includes(":")) x = x.split(":")[0]!;
		return isIP(x) && !x.includes("%") ? plainIp(x) : undefined;
	};
	const last = (name: string) => h.headers.get(name)?.flatMap((v) => v.split(",")).at(-1);
	const fwd = last("forwarded");
	const xff = last("x-forwarded-for");
	const param = fwd
		?.split(";")
		.map((x) => x.trim())
		.find((x) => x.toLowerCase().startsWith("for="));
	const a = fwd === undefined ? strip(xff) : strip(param?.slice(4));
	return fwd !== undefined && xff !== undefined && a !== strip(xff) ? undefined : a;
}

/** Matcher for `ws.trustedProxies` (IP addresses and prefixes). */
export function trustedProxies(list: string[]): (ip: string) => boolean {
	const b = new BlockList();
	for (const e of list) {
		const [addr = "", bits] = e.split("/");
		const type = isIPv4(addr) ? "ipv4" : "ipv6";
		if (bits === undefined) b.addAddress(addr, type);
		else b.addSubnet(addr, Number(bits), type);
	}
	return (ip) => {
		const v4 = ip.startsWith("::ffff:") && isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
		return b.check(v4, isIPv4(v4) ? "ipv4" : "ipv6");
	};
}

// ---------------------------------------------------------------------------
// Server

/** Settings of a WebSocket listener (from `listen` and `ws`, 11.4). */
export type WsServeOptions = {
	/** Only this path (`http-path`, with "/"); undefined = every path (WS18). */
	path?: string;
	origins?: string[];
	trustedProxies?: string[];
	/** PEM files for `/tls/ws` (WS17); reloaded when they change. */
	tls?: { cert: string; key: string };
	timers?: WsTimers;
};

/**
 * Listens for WebSocket (3.1): limits from 9.2 from the TCP accept (behind a trusted
 * proxy from the head), upgrade, then handshake and call layer like `serveNode`. The upgrade
 * counts into the 10 s of the handshake. `server.close()` only stops listening.
 */
export function serveWs(service: Service, cfg: NodeConfig, o: WsServeOptions = {}): Server {
	const g = cfg.gate ?? createGate(cfg.limits ?? DEFAULT_LIMITS);
	const trusted = trustedProxies(o.trustedProxies ?? []);
	const origins = o.origins ?? [];
	const timeout = cfg.accept.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
	const handle = (socket: Socket) => {
		const start = Date.now();
		socket.setNoDelay(true);
		socket.setKeepAlive(true, KEEPALIVE_IDLE_MS);
		socket.on("error", () => {});
		const peer = socket.remoteAddress ?? "";
		const viaProxy = trusted(peer);
		// directly: limits from the TCP accept; behind a proxy only with the address from the head
		let a = viaProxy ? undefined : admitOrClose(cfg, g, socket, peer);
		if (!viaProxy && !a) return;
		const timer = setTimeout(() => socket.destroy(), timeout).unref();
		const stop = (status?: number) => {
			clearTimeout(timer);
			if (a) releaseConn(g, a);
			if (status && !socket.destroyed) refuse(socket, status);
		};
		void readHead(socket).then((h) => {
			if (socket.destroyed || !h) return stop(400);
			const r = checkUpgrade(h, o.path, origins);
			if (typeof r === "number") return stop(r);
			const fwd = viaProxy ? forwardedFor(h) : undefined;
			const ip = fwd ?? peer;
			a ??= admitOrClose(cfg, g, socket, ip);
			if (!a) return clearTimeout(timer);
			clearTimeout(timer);
			socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAcceptKey(r)}\r\n\r\n`);
			// behind a proxy the port of the client is unknown (12.2: node.nat.observed null)
			const address: MessageAddress = fwd ? { localAddress: socket.localAddress, remoteAddress: fwd, remoteFamily: isIPv4(fwd) ? "IPv4" : "IPv6" } : { localAddress: socket.localAddress, remoteAddress: socket.remoteAddress, remotePort: socket.remotePort, remoteFamily: socket.remoteFamily };
			const ms = messageSocket((ev) => wsLink(socket, true, ev, h.rest, o.timers), address);
			socket.resume();
			serveAdmitted(service, cfg, g, ms, a, ip, Math.max(1, timeout - (Date.now() - start)));
		});
	};
	if (!o.tls) {
		const plain = createServer(handle);
		sweepListener(plain, g);
		return plain;
	}
	const files = o.tls;
	const read = () => ({ cert: readFileSync(files.cert), key: readFileSync(files.key) });
	let seen = read();
	const server = createTlsServer({ ...seen, ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2" }, handle);
	sweepListener(server, g);
	// new certificate (e.g. renewed) without restart (WS17): checked at every connection before
	// its TLS handshake, as in Go and Rust; a pair that does not load (yet) keeps the old one
	// (PLANUNG WSB11). A change is a change of the content, not of the modification time: a copy
	// keeps the time of its source (Windows, `cp -p`) and the time has coarse steps (PLANUNG ZBB6).
	server.prependListener("connection", () => {
		let now: typeof seen;
		try {
			now = read();
		} catch {
			return; // a file missing for a moment (replaced by renaming): keep the old pair
		}
		if (now.cert.equals(seen.cert) && now.key.equals(seen.key)) return;
		// a half written pair is tried again only when the files change again
		seen = now;
		try {
			server.setSecureContext({ ...now, minVersion: "TLSv1.2" });
		} catch {
			// keep the old context
		}
	});
	return server;
}

// ---------------------------------------------------------------------------
// Client

let systemCa: string[] | undefined;

/** Certificates of the system store (WS16: also company CAs), read once. */
function caCertificates(): string[] {
	systemCa ??= getCACertificates("system");
	return systemCa;
}

/**
 * Settings for dialing WebSocket; `ca` replaces the store (tests), the check stays on;
 * `proxy` as in node.json (3.1, default: from the environment).
 */
export type WsDialOptions = { ca?: string[]; timers?: WsTimers; proxy?: ProxySetting };

/**
 * Dials a WebSocket address (3.1) as a byte stream for `connectHello`: TCP or TLS, upgrade
 * without extensions and subprotocol, then the message link. Everything counts into the
 * 10 s of the handshake.
 */
export function wsOpener(t: WsTarget, o: WsDialOptions = {}): Opener {
	return {
		open: () => {
			let s: Socket | undefined;
			const ms = messageSocket((ev) => {
				const { host, port } = t.address;
				const family = t.address.family ? { family: t.address.family } : {};
				const tlsOpts = { ...(isIP(host) ? {} : { servername: host }), ALPNProtocols: ["http/1.1"], ca: o.ca ?? caCertificates(), minVersion: "TLSv1.2" as const };
				// through an HTTP proxy (3.1): CONNECT first, then TLS and the upgrade in the tunnel
				const via = proxyFor(o.proxy, host, port, !t.tls);
				const abort = new AbortController();
				let raw: Socket | undefined;
				let link: MessageLink | undefined;
				let paused = false;
				const fail = (e: Error = alligatorError("handshake", "handshake failed")) => {
					raw?.destroy();
					ev.error(e);
				};
				const ready = new Promise<MessageLink>((resolve, reject) => {
					const watch = (r: Socket) =>
						r.once("error", () => {
							if (!link) {
								fail();
								reject(wsError());
							}
						});
					const upgrade = (r: Socket) => {
						if (s) Object.assign(s, { localAddress: r.localAddress, remoteAddress: r.remoteAddress, remotePort: r.remotePort, remoteFamily: r.remoteFamily });
						const key = randomBytes(16).toString("base64");
						const hostHeader = `${host.includes(":") ? `[${host}]` : host}:${port}`;
						r.write(`GET ${t.path} HTTP/1.1\r\nHost: ${hostHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
						void readHead(r).then((h) => {
							const ok =
								h &&
								/^HTTP\/1\.1 101( |$)/.test(h.line) &&
								one(h, "upgrade")?.toLowerCase() === "websocket" &&
								tokens(h, "connection").includes("upgrade") &&
								one(h, "sec-websocket-accept") === wsAcceptKey(key) &&
								!h.headers.has("sec-websocket-extensions") &&
								!h.headers.has("sec-websocket-protocol");
							if (!ok) {
								fail();
								return reject(wsError());
							}
							link = wsLink(r, false, ev, h.rest, o.timers);
							if (!paused) r.resume();
							resolve(link);
						});
					};
					const start = (r: Socket, event: "connect" | "secureConnect" | undefined) => {
						raw = r;
						r.setNoDelay(true);
						r.setKeepAlive(true, KEEPALIVE_IDLE_MS);
						watch(r);
						if (event) r.once(event, () => upgrade(r));
						else upgrade(r);
					};
					if (!via) {
						start(t.tls ? tlsConnect({ host, port, ...family, ...tlsOpts }) : netConnect({ host, port, ...family }), t.tls ? "secureConnect" : "connect");
						return;
					}
					connectProxy(via, host, port, HANDSHAKE_TIMEOUT_MS, abort.signal).then(
						(tunnel) => (t.tls ? start(tlsConnect({ socket: tunnel, ...tlsOpts }), "secureConnect") : start(tunnel, undefined)),
						(e: Error) => {
							// the proxy's answer is the error of the attempt (refused, no answer)
							fail(e);
							reject(e);
						},
					);
				});
				ready.catch(() => {});
				return {
					send: async (m) => (await ready).send(m),
					end: async () => (await ready).end(),
					destroy: () => {
						abort.abort();
						if (link) link.destroy();
						else raw?.destroy();
					},
					pause: () => {
						paused = true;
						link?.pause();
					},
					resume: () => {
						paused = false;
						link?.resume();
					},
				};
			});
			s = ms;
			return ms;
		},
	};
}
