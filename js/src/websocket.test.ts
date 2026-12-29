// WebSocket transport (SPEC 3.1, PLANUNG WS.3, WS.7): frames, upgrade, Origin, proxies, liveness,
// closing, backpressure, limits and TLS.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toHex } from "./bytes.ts";
import { runNode } from "./run.ts";
import { connect as netConnect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { test } from "node:test";
import { createIdentity } from "./identity.ts";
import { createGate, DEFAULT_LIMITS, serveNode, type NodeConfig } from "./limits.ts";
import { messageSocket, type MessageEvents, type MessageLink } from "./message.ts";
import { parseMultiaddr, webSocketTarget } from "./multiaddr.ts";
import { connectAddrs } from "./dial.ts";
import type { HandshakeConfig } from "./noise.ts";
import { closeRpc, closeRpcGracefully, createService, invokeName, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello, type Opener } from "./transport.ts";
import { encodeWsFrame, serveWs, wsAcceptKey, wsLink, wsOpener, type WsServeOptions } from "./websocket.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const serverPeer = createIdentity(seed(2), "classic").peerId;
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: serverPeer };
const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0]! }]);
const hello = { features: 0n, tokenRefs: [], manifestHash: service.manifestHash };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const certPem = readFileSync(new URL("./testdata/ws-test-cert.pem", import.meta.url), "utf8");
const keyPath = new URL("./testdata/ws-test-key.pem", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const certPath = new URL("./testdata/ws-test-cert.pem", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

async function listen(t: T, server: Server): Promise<number> {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	return (server.address() as AddressInfo).port;
}

/** A node with `echo` on WebSocket; `conns` are the accepted connections. */
async function wsNode(t: T, o: WsServeOptions = {}, extra: Partial<NodeConfig> = {}): Promise<{ port: number; conns: RpcConn[] }> {
	const conns: RpcConn[] = [];
	// many test connections from 127.0.0.1 within a second
	const limits = { ...DEFAULT_LIMITS, handshakeRate: 1000, perPeer: 100 };
	const cfg: NodeConfig = { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, limits, onConn: (c) => conns.push(c), ...extra };
	const port = await listen(t, serveWs(service, cfg, o));
	t.after(() => conns.forEach(closeRpc));
	return { port, conns };
}

function ma(port: number, rest = "/ws"): Uint8Array {
	return parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}${rest}`);
}

async function dialWs(t: T, port: number, rest = "/ws"): Promise<RpcConn> {
	const c = serveRpc(await connectAddrs([ma(port, rest)], clientCfg, hello), undefined, {});
	t.after(() => closeRpc(c));
	return c;
}

/** Raw HTTP: sends `head` and returns the first answer line (or "closed"). */
function rawRequest(port: number, head: string, wait = 2000): Promise<{ status: string; text: string }> {
	return new Promise((resolve) => {
		const s = netConnect({ host: "127.0.0.1", port });
		let text = "";
		const timer = setTimeout(() => (s.destroy(), resolve({ status: "open", text })), wait);
		s.on("data", (d) => {
			text += d.toString("latin1");
			if (text.includes("\r\n\r\n")) s.destroy(); // whole head: enough
		});
		s.on("error", () => {});
		s.on("close", () => {
			clearTimeout(timer);
			resolve({ status: text ? text.split("\r\n")[0]! : "closed", text });
		});
		s.write(head);
	});
}

const key = () => randomBytes(16).toString("base64");
function upgrade(path = "/", extra: string[] = []): string {
	return [`GET ${path} HTTP/1.1`, "Host: 127.0.0.1", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${key()}`, "Sec-WebSocket-Version: 13", ...extra, "", ""].join("\r\n");
}

/**
 * A pair of TCP sockets; the server side is a `wsLink` (server=true) whose events are
 * recorded, the client side stays raw.
 */
async function linkPair(t: T, timers = {}): Promise<{ raw: Socket; link: MessageLink; got: Uint8Array[]; ended: () => boolean; error: () => Error | undefined; serverSocket: Socket }> {
	const got: Uint8Array[] = [];
	let ended = false;
	let error: Error | undefined;
	let serverSocket!: Socket;
	let link!: MessageLink;
	const accepted = new Promise<void>((resolve) => {
		const server = createServer((s) => {
			serverSocket = s;
			const ev: MessageEvents = { message: (m) => got.push(m), end: () => (ended = true), error: (e) => (error = e) };
			link = wsLink(s, true, ev, Buffer.alloc(0), timers);
			resolve();
		});
		void listen(t, server).then((port) => {
			raw = netConnect({ host: "127.0.0.1", port });
			raw.on("error", () => {});
		});
	});
	let raw!: Socket;
	await accepted;
	t.after(() => {
		raw.destroy();
		serverSocket.destroy();
	});
	return { raw, link, got, ended: () => ended, error: () => error, serverSocket };
}

async function until(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error(`timeout: ${what}`);
		await sleep(10);
	}
}

/** Frame as a client sends it, with free choice of FIN, opcode, mask and RSV. */
function rawFrame(op: number, payload: Uint8Array, o: { fin?: boolean; mask?: boolean; rsv?: number } = {}): Buffer {
	const f = encodeWsFrame(op, payload, o.mask ?? true);
	if (o.fin === false) f[0]! &= 0x7f;
	if (o.rsv) f[0]! |= o.rsv;
	return f;
}

test("WebSocket: echo over /ws, also with http-path and many messages", async (t) => {
	const { port, conns } = await wsNode(t);
	const c = await dialWs(t, port);
	assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
	const big = new Uint8Array(60_000).fill(7);
	assert.deepEqual(await invokeName(c, "echo", [big]), big);
	assert.equal(conns[0]!.sc.socket.remoteAddress, "127.0.0.1");
	// a listener with http-path takes only its path
	const p = await wsNode(t, { path: "/alligator" });
	const d = await dialWs(t, p.port, "/ws/http-path/alligator");
	assert.equal(await invokeName(d, "echo", [1]), 1);
	await assert.rejects(connectAddrs([ma(p.port, "/ws/http-path/other")], clientCfg, hello));
});

test("WebSocket frames: 65535 bytes pass, 65536 and empty messages fail", async (t) => {
	const a = await linkPair(t);
	a.raw.write(rawFrame(2, new Uint8Array(65535).fill(1)));
	await until("message", () => a.got.length === 1);
	assert.equal(a.got[0]!.length, 65535);
	assert.equal(a.error(), undefined);
	// 65536 bytes need the 64-bit length: connection error
	const b = await linkPair(t);
	const head = Buffer.from([0x82, 0xff, 0, 0, 0, 0, 0, 1, 0, 0, 1, 2, 3, 4]);
	b.raw.write(head);
	await until("error", () => b.error() !== undefined);
	const c = await linkPair(t);
	c.raw.write(rawFrame(2, new Uint8Array(0)));
	await until("error on empty", () => c.error() !== undefined);
	// split into two continuation frames that together are too large
	const d = await linkPair(t);
	d.raw.write(rawFrame(2, new Uint8Array(40_000), { fin: false }));
	d.raw.write(rawFrame(0, new Uint8Array(30_000)));
	await until("error on split too large", () => d.error() !== undefined);
	assert.equal(d.got.length, 0);
});

test("WebSocket frames: text, reserved bits, unknown opcode and unmasked frames fail", async (t) => {
	for (const [name, f] of [
		["text", rawFrame(1, Buffer.from("hi"))],
		["rsv", rawFrame(2, Uint8Array.of(1), { rsv: 0x40 })],
		["opcode 3", rawFrame(3, Uint8Array.of(1))],
		["opcode 11", rawFrame(11, new Uint8Array(0))],
		["unmasked to the server", rawFrame(2, Uint8Array.of(1), { mask: false })],
		["control frame split", rawFrame(9, new Uint8Array(0), { fin: false })],
		["continuation without start", rawFrame(0, Uint8Array.of(1))],
	] as const) {
		const p = await linkPair(t);
		p.raw.write(f);
		await until(name, () => p.error() !== undefined);
		assert.equal(p.got.length, 0, name);
	}
});

test("WebSocket frames: split message with ping in between arrives, ping gets pong", async (t) => {
	const p = await linkPair(t);
	const pongs: Buffer[] = [];
	p.raw.on("data", (d: Buffer) => pongs.push(d));
	p.raw.write(rawFrame(2, Uint8Array.of(1, 2), { fin: false }));
	p.raw.write(rawFrame(9, Uint8Array.of(9, 9)));
	p.raw.write(rawFrame(0, Uint8Array.of(3), { fin: false }));
	p.raw.write(rawFrame(0, Uint8Array.of(4)));
	await until("message", () => p.got.length === 1);
	assert.deepEqual([...p.got[0]!], [1, 2, 3, 4]);
	await until("pong", () => pongs.length > 0);
	assert.deepEqual([...Buffer.concat(pongs)], [0x8a, 2, 9, 9], "pong unmasked with the payload");
	// more than 10 pings per second
	const q = await linkPair(t);
	for (let i = 0; i < 11; i++) q.raw.write(rawFrame(9, new Uint8Array(0)));
	await until("ping flood", () => q.error() !== undefined);
});

test("WebSocket: frames from the server to the client unmasked, masked ones fail at the client", async (t) => {
	let rawServer!: Socket;
	const server = createServer((s) => (rawServer = s));
	const port = await listen(t, server);
	const client = netConnect({ host: "127.0.0.1", port });
	await new Promise((r) => client.once("connect", r));
	t.after(() => {
		client.destroy();
		rawServer.destroy();
	});
	let error: Error | undefined;
	const got: Uint8Array[] = [];
	wsLink(client, false, { message: (m) => got.push(m), end: () => {}, error: (e) => (error = e) }, Buffer.alloc(0));
	await until("accepted", () => rawServer !== undefined);
	rawServer.write(encodeWsFrame(2, Uint8Array.of(5), false));
	await until("message", () => got.length === 1);
	rawServer.write(encodeWsFrame(2, Uint8Array.of(6), true));
	await until("error", () => error !== undefined);
});

test("WebSocket: ping after silence, closed when nothing comes back", async (t) => {
	const t0 = Date.now(); // before the connection: how late the test notices the ping does not count
	const p = await linkPair(t, { idleMs: 100, deadMs: 150 });
	const seen: Buffer[] = [];
	p.raw.on("data", (d: Buffer) => seen.push(d));
	await until("ping", () => seen.length > 0);
	assert.deepEqual([...seen[0]!], [0x89, 0], "empty ping");
	await until("closed", () => p.error() !== undefined);
	assert.ok(Date.now() - t0 >= 250, "only after the second period");
	// an answering side stays open; it has a second to answer, for a busy computer
	const q = await linkPair(t, { idleMs: 100, deadMs: 1000 });
	q.raw.on("data", (d: Buffer) => {
		if (d[0] === 0x89) q.raw.write(rawFrame(10, new Uint8Array(0)));
	});
	await sleep(1500);
	assert.equal(q.error(), undefined);
});

test("WebSocket: graceful close with Close frames in both directions", async (t) => {
	const { port, conns } = await wsNode(t);
	const c = await dialWs(t, port);
	assert.equal(await invokeName(c, "echo", ["x"]), "x");
	await until("server conn", () => conns.length === 1);
	const sock = conns[0]!.sc.socket;
	const closed = new Promise<unknown>((r) => sock.once("close", () => r(sock.errored)));
	await closeRpcGracefully(c);
	assert.equal(await closed, null, "server side closed without error");
	// on the frame level: end() sends Close 1000, the other side answers
	const p = await linkPair(t);
	const seen: Buffer[] = [];
	p.raw.on("data", (d: Buffer) => seen.push(d));
	void p.link.end();
	await until("close frame", () => seen.length > 0);
	assert.deepEqual([...seen[0]!], [0x88, 2, 0x03, 0xe8]);
	const gone = new Promise((r) => p.raw.once("close", r));
	p.raw.write(rawFrame(8, Uint8Array.of(0x03, 0xe8)));
	await until("end", () => p.ended());
	await gone;
	assert.equal(p.error(), undefined);
});

test("WebSocket: backpressure, the server stops reading while the application does not take", async (t) => {
	let srv!: Socket;
	const server = createServer((s) => {
		srv = messageSocket((ev) => wsLink(s, true, ev, Buffer.alloc(0)));
	});
	const port = await listen(t, server);
	const raw = netConnect({ host: "127.0.0.1", port });
	t.after(() => {
		raw.destroy();
		srv?.destroy();
	});
	await until("accepted", () => srv !== undefined);
	const msg = rawFrame(2, new Uint8Array(60_000));
	for (let i = 0; i < 100; i++) raw.write(msg);
	await sleep(300);
	assert.ok(srv.readableLength < 1_000_000, `buffered ${srv.readableLength}`);
	let n = 0;
	srv.on("data", (d: Buffer) => (n += d.length));
	await until("all", () => n === 100 * 60_002);
});

test("WebSocket upgrade: 404, 403, 400 and what is accepted", async (t) => {
	const { port } = await wsNode(t, { path: "/a", origins: ["https://app.example.org"] });
	const status = async (head: string) => (await rawRequest(port, head)).status;
	assert.match(await status(upgrade("/a")), /^HTTP\/1\.1 101 /);
	assert.match(await status(upgrade("/a?x=1")), /^HTTP\/1\.1 101 /, "query is not part of the path");
	assert.match(await status(upgrade("/b")), / 404 /, "other path");
	assert.match(await status("GET /a HTTP/1.1\r\nHost: x\r\n\r\n"), / 404 /, "no upgrade");
	assert.match(await status(upgrade("/a", ["Origin: https://evil.example"])), / 403 /);
	assert.match(await status(upgrade("/a", ["Origin: https://app.example.org"])), / 101 /);
	assert.match(await status(upgrade("/a").replace("GET", "POST")), / 400 /);
	assert.match(await status(upgrade("/a").replace("HTTP/1.1", "HTTP/1.0")), / 400 /);
	assert.match(await status(upgrade("/a").replace("Version: 13", "Version: 8")), / 400 /);
	assert.match(await status(upgrade("/a").replace(/Key: .*/, "Key: abc")), / 400 /);
	assert.match(await status(upgrade("/a").replace("Host: 127.0.0.1\r\n", "")), / 400 /);
	assert.match(await status(upgrade("/a").replace("Connection: Upgrade", "Connection: keep-alive")), / 400 /);
	assert.match(await status(upgrade("/a", ["Content-Length: 3"])), / 400 /, "body");
	assert.match(await status(upgrade("/a") + "xyz"), / 400 /, "bytes after the head");
	assert.match(await status(upgrade("/a", [`X-Pad: ${"p".repeat(9000)}`])), / 400 /, "head larger than 8 KB");
	assert.match(await status(upgrade("/a", Array.from({ length: 64 }, (_, i) => `X-${i}: 1`))), / 400 /, "more than 64 lines");
	// offered extensions and subprotocols are ignored, the answer names neither
	const r = await rawRequest(port, upgrade("/a", ["Sec-WebSocket-Extensions: permessage-deflate", "Sec-WebSocket-Protocol: chat"]));
	assert.match(r.status, / 101 /);
	assert.doesNotMatch(r.text, /sec-websocket-(extensions|protocol)/i);
	assert.doesNotMatch(r.text, /alligator/i);
	// without http-path every path; "*" allows every origin
	const any = await wsNode(t, { origins: ["*"] });
	assert.match((await rawRequest(any.port, upgrade("/irgendwo", ["Origin: https://x.example"]))).status, / 101 /);
});

test("WebSocket upgrade: the accept key follows RFC 6455", () => {
	assert.equal(wsAcceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
});

test("WebSocket upgrade: an upgrade that does not finish within the handshake time closes", async (t) => {
	const { port } = await wsNode(t, {}, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0, timeoutMs: 300 } });
	const t0 = Date.now();
	const r = await rawRequest(port, "GET / HTTP/1.1\r\nHost: x\r\n", 3000);
	assert.equal(r.status, "closed");
	assert.ok(Date.now() - t0 < 2000);
});

/** Dials with own head lines (e.g. X-Forwarded-For) and returns the server's view of the connection. */
function rawOpener(port: number, extra: string[]): Opener {
	return {
		open: () =>
			messageSocket((ev) => {
				const s = netConnect({ host: "127.0.0.1", port });
				const k = key();
				let link: MessageLink | undefined;
				const ready = new Promise<MessageLink>((resolve) => {
					s.once("connect", () => s.write(upgrade("/", [...extra]).replace(/Key: .*/, `Key: ${k}`)));
					let buf = Buffer.alloc(0);
					const onData = (d: Buffer) => {
						buf = Buffer.concat([buf, d]);
						const i = buf.indexOf("\r\n\r\n");
						if (i < 0) return;
						s.off("data", onData);
						s.pause();
						link = wsLink(s, false, ev, buf.subarray(i + 4));
						s.resume();
						resolve(link);
					};
					s.on("data", onData);
				});
				return {
					send: async (m) => (await ready).send(m),
					end: async () => (await ready).end(),
					destroy: () => (link ? link.destroy() : s.destroy()),
					pause: () => link?.pause(),
					resume: () => link?.resume(),
				};
			}),
	};
}

test("WebSocket: trusted proxies pass the client address on, others are ignored", async (t) => {
	const viaProxy = await wsNode(t, { trustedProxies: ["127.0.0.0/8"] });
	const dial = async (port: number, extra: string[]) => {
		const c = serveRpc(await connectHello(rawOpener(port, extra), clientCfg, hello), undefined, {});
		t.after(() => closeRpc(c));
		await invokeName(c, "echo", [0]);
	};
	await dial(viaProxy.port, ["X-Forwarded-For: 198.51.100.1, 203.0.113.7"]);
	await dial(viaProxy.port, ['Forwarded: for=192.0.2.1, for="[2001:db8::1]:4711"']);
	await dial(viaProxy.port, []);
	const seen = viaProxy.conns.map((c) => [c.sc.socket.remoteAddress, c.sc.socket.remotePort]);
	assert.deepEqual(seen[0], ["203.0.113.7", undefined], "last entry, port unknown");
	assert.deepEqual(seen[1], ["2001:db8::1", undefined]);
	assert.equal(seen[2]![0], "127.0.0.1", "without the head the proxy's address");
	// a proxy sets one head and passes on the other as the client wrote it (IN8)
	const both: Array<[string[], string]> = [
		[["Forwarded: for=192.0.2.66", "X-Forwarded-For: 203.0.113.7"], "127.0.0.1"],
		[["Forwarded: for=unknown", "X-Forwarded-For: 203.0.113.7"], "127.0.0.1"],
		[["Forwarded: proto=https", "X-Forwarded-For: 203.0.113.7"], "127.0.0.1"],
		[["Forwarded: for=\u00fc\u00fc\u00fc", "X-Forwarded-For: \u00fc"], "127.0.0.1"],
		[["Forwarded: for=203.0.113.7", "X-Forwarded-For: 1.2.3.4, 203.0.113.7"], "203.0.113.7"],
		[['Forwarded: for="[2001:DB8:0::1]"', "X-Forwarded-For: 2001:db8::1"], "2001:db8::1"],
		[["X-Forwarded-For: ::ffff:cb00:7107"], "203.0.113.7"],
	];
	for (const [extra] of both) await dial(viaProxy.port, extra);
	assert.deepEqual(
		viaProxy.conns.slice(3).map((c) => c.sc.socket.remoteAddress),
		both.map(([, want]) => want),
	);
	const direct = await wsNode(t, {});
	await dial(direct.port, ["X-Forwarded-For: 203.0.113.7"]);
	assert.equal(direct.conns[0]!.sc.socket.remoteAddress, "127.0.0.1", "head of an untrusted sender is ignored");
});

test("WebSocket: limits per IP count TCP and WebSocket together", async (t) => {
	const gate = createGate({ total: 100, perPeer: 10, perIp: 1, handshakes: 10, handshakeRate: 100, keyFetchesPerIp: 10 });
	const conns: RpcConn[] = [];
	const cfg: NodeConfig = { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, gate, onConn: (c) => conns.push(c) };
	const tcpPort = await listen(t, serveNode(service, cfg));
	const wsPort = await listen(t, serveWs(service, cfg));
	t.after(() => conns.forEach(closeRpc));
	const c = serveRpc(await connectHello({ host: "127.0.0.1", port: tcpPort }, clientCfg, hello), undefined, {});
	t.after(() => closeRpc(c));
	await assert.rejects(connectAddrs([ma(wsPort)], clientCfg, hello), "second connection from the same IP");
	closeRpc(c);
	await c.done;
	await until("released", () => gate.total === 0);
	const d = await dialWs(t, wsPort);
	assert.equal(await invokeName(d, "echo", [2]), 2);
});

test("WebSocket over TLS: /tls/ws with the certificate checked, ALPN http/1.1", async (t) => {
	const { port } = await wsNode(t, { tls: { cert: certPath, key: keyPath } });
	const target = webSocketTarget(ma(port, "/tls/ws"));
	assert.equal(target.url, `wss://127.0.0.1:${port}/`);
	const c = serveRpc(await connectHello(wsOpener(target, { ca: [certPem] }), clientCfg, hello), undefined, {});
	t.after(() => closeRpc(c));
	assert.equal(await invokeName(c, "echo", ["tls"]), "tls");
	// without the test CA the certificate is not trusted, and there is no switch to skip the check
	await assert.rejects(connectAddrs([ma(port, "/tls/ws")], clientCfg, hello));
	// plain /ws against a TLS listener fails too
	await assert.rejects(connectAddrs([ma(port, "/ws")], clientCfg, hello));
});

const testdata = (name: string) => new URL(`./testdata/${name}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

test("WebSocket over TLS: the certificate reloads without restart, a half written pair keeps the old one", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-wss-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const put = (file: string, from: string) => copyFileSync(testdata(from), join(dir, file));
	const pair = (n: number) => (put("cert.pem", `ws-leaf${n}.pem`), put("key.pem", `ws-leaf${n}-key.pem`));
	pair(1);
	const { port } = await wsNode(t, { tls: { cert: join(dir, "cert.pem"), key: join(dir, "key.pem") } });
	const target = webSocketTarget(ma(port, "/tls/ws"));
	const ca = (n: number) => [readFileSync(testdata(`ws-ca${n}.pem`), "utf8")];
	const works = async (n: number) => {
		try {
			const sc = await connectHello(wsOpener(target, { ca: ca(n) }), clientCfg, hello);
			sc.socket.destroy();
			return true;
		} catch {
			return false;
		}
	};
	assert.ok(await works(1), "first certificate");
	assert.ok(!(await works(2)), "wrong CA accepted");
	// a renewed certificate counts from the next connection on (WS17)
	pair(2);
	assert.ok(await works(2), "new certificate");
	assert.ok(!(await works(1)), "old certificate");
	// only the certificate is new: the pair does not fit, the old one stays
	put("cert.pem", "ws-leaf1.pem");
	assert.ok(await works(2), "half written pair taken");
	put("key.pem", "ws-leaf1-key.pem");
	assert.ok(await works(1), "complete pair not taken");
});

test("runNode: listens on /ws and /tls/ws from listen, TLS files relative to node.json", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-ws-"));
	writeFileSync(join(dir, "node.seed"), toHex(seed(2)) + "\n");
	mkdirSync(join(dir, "tls"));
	copyFileSync(certPath, join(dir, "tls", "cert.pem"));
	copyFileSync(keyPath, join(dir, "tls", "key.pem"));
	const cfg = {
		v: 1,
		seed: "node.seed",
		appKey: "test",
		profile: "classic",
		listen: ["/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0/ws/http-path/alligator", "/ip4/127.0.0.1/tcp/0/wss"],
		ws: { tls: { cert: "tls/cert.pem", key: "tls/key.pem" } },
		mdns: false,
		local: false,
	};
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	const n = await runNode(join(dir, "node.json"));
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	assert.equal(n.addresses.length, 1, "TCP only");
	assert.equal(n.webSockets.length, 2);
	assert.match(n.webSockets[0]!, /^ws:\/\/127\.0\.0\.1:\d+\/alligator$/);
	assert.match(n.webSockets[1]!, /^wss:\/\/127\.0\.0\.1:\d+\/$/);
	const port = (u: string) => Number(/:(\d+)\//.exec(u)![1]);
	const ws = serveRpc(await connectAddrs([ma(port(n.webSockets[0]!), "/ws/http-path/alligator")], clientCfg, hello), undefined, {});
	t.after(() => closeRpc(ws));
	assert.ok(ws.sc.remotePeerId, "handshake over /ws");
	const target = webSocketTarget(ma(port(n.webSockets[1]!), "/tls/ws"));
	const wss = serveRpc(await connectHello(wsOpener(target, { ca: [certPem] }), clientCfg, hello), undefined, {});
	t.after(() => closeRpc(wss));
	assert.ok(wss.sc.remotePeerId, "handshake over /tls/ws");
});
