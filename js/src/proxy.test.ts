// HTTP proxy for outgoing connections (SPEC 3.1, PLANUNG WS.7b): choice of the proxy, NO_PROXY,
// CONNECT for TCP, /ws and /tls/ws, refusal as a clear error.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { isAlligatorError } from "./errors.ts";
import { createIdentity } from "./identity.ts";
import { DEFAULT_LIMITS, serveNode } from "./limits.ts";
import { parseMultiaddr, webSocketTarget } from "./multiaddr.ts";
import { connectAddrsWith } from "./dial.ts";
import type { HandshakeConfig } from "./noise.ts";
import { fetchPkarr, publishPkarr } from "./pkarr-relay.ts";
import { connectProxy, noProxyMatch, proxyFor, type ProxySetting } from "./proxy.ts";
import { closeRpc, createService, invokeName, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello } from "./transport.ts";
import { serveWs, wsOpener } from "./websocket.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const cfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0]! }]);
const hello = { features: 0n, tokenRefs: [], manifestHash: service.manifestHash };
const file = (n: string) => new URL(`./testdata/${n}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

async function listen(t: T, server: Server): Promise<number> {
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	return (server.address() as AddressInfo).port;
}

/** Sets environment variables for one test; `undefined` removes them. */
function setEnv(t: T, vars: Record<string, string | undefined>) {
	for (const [k, v] of Object.entries(vars)) {
		const old = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
		t.after(() => {
			if (old === undefined) delete process.env[k];
			else process.env[k] = old;
		});
	}
}

const PROXY_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"];
const clearEnv = (t: T) => setEnv(t, Object.fromEntries(PROXY_ENV.map((k) => [k, undefined])));

/**
 * CONNECT proxy on 127.0.0.1 that sends every target to 127.0.0.1 with the same port. `mode`
 * "ok" tunnels, "refuse" answers 403, "garbage" answers something else, "silent" never answers.
 */
async function testProxy(t: T, mode: "ok" | "refuse" | "garbage" | "silent" = "ok"): Promise<{ addr: string; seen: string[] }> {
	const seen: string[] = [];
	const open: Socket[] = [];
	const server = createServer((c) => {
		open.push(c);
		c.on("error", () => {});
		let buf = "";
		const onData = (d: Buffer) => {
			buf += d.toString("latin1");
			const end = buf.indexOf("\r\n\r\n");
			if (end < 0) return;
			c.off("data", onData);
			const m = /^CONNECT (\S+) HTTP\/1\.1\r\n/.exec(buf);
			if (!m) return void c.destroy();
			seen.push(m[1]!);
			if (mode === "silent") return;
			if (mode === "refuse") return void c.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
			if (mode === "garbage") return void c.end("SSH-2.0-nope\r\n\r\n");
			const port = Number(m[1]!.slice(m[1]!.lastIndexOf(":") + 1));
			const up = netConnect({ host: "127.0.0.1", port });
			open.push(up);
			up.on("error", () => c.destroy());
			up.once("connect", () => {
				c.write("HTTP/1.1 200 Connection established\r\n\r\n");
				const rest = buf.slice(end + 4);
				if (rest) up.write(Buffer.from(rest, "latin1"));
				c.pipe(up).pipe(c);
			});
		};
		c.on("data", onData);
	});
	const port = await listen(t, server);
	t.after(() => open.forEach((s) => s.destroy()));
	return { addr: `127.0.0.1:${port}`, seen };
}

async function tcpNode(t: T): Promise<number> {
	const conns: RpcConn[] = [];
	const port = await listen(t, serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, limits: { ...DEFAULT_LIMITS, handshakeRate: 1000 }, onConn: (c) => conns.push(c) }));
	t.after(() => conns.forEach(closeRpc));
	return port;
}

async function wsNode(t: T, tls?: { cert: string; key: string }): Promise<number> {
	const conns: RpcConn[] = [];
	const port = await listen(t, serveWs(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, limits: { ...DEFAULT_LIMITS, handshakeRate: 1000 }, onConn: (c) => conns.push(c) }, tls ? { tls } : {}));
	t.after(() => conns.forEach(closeRpc));
	return port;
}

async function echoVia(ma: string, proxy: ProxySetting): Promise<void> {
	const c = serveRpc(await connectAddrsWith([parseMultiaddr(ma)], cfg, hello, { proxy }), undefined, {});
	try {
		assert.equal(await invokeName(c, "echo", ["via"]), "via");
	} finally {
		closeRpc(c);
	}
}

test("NO_PROXY: names, subdomains, IPs, prefixes and ports", () => {
	const cases: Array<[string, string, number, boolean]> = [
		["*", "example.org", 443, true],
		["example.org", "example.org", 443, true],
		["example.org", "a.example.org", 443, true],
		["example.org", "badexample.org", 443, false],
		[".example.org", "example.org", 443, false],
		[".example.org", "a.example.org", 443, true],
		["Example.ORG", "example.org.", 443, true],
		["example.org:8443", "example.org", 443, false],
		["example.org:443", "example.org", 443, true],
		["10.0.0.0/8", "10.1.2.3", 443, true],
		["10.0.0.0/8", "11.1.2.3", 443, false],
		["192.0.2.1", "192.0.2.1", 1, true],
		["[2001:db8::1]:443", "2001:db8::1", 443, true],
		["a.org, b.org", "b.org", 443, true],
		["", "example.org", 443, false],
	];
	for (const [list, host, port, want] of cases) assert.equal(noProxyMatch(list, host, port), want, `${list} ${host}:${port}`);
});

test("proxyFor: environment, setting false or URL, loopback always direct", (t) => {
	clearEnv(t);
	setEnv(t, { HTTPS_PROXY: "http://proxy.example:3128", HTTP_PROXY: "plain.example", NO_PROXY: "internal.example" });
	assert.equal(proxyFor(undefined, "node.example", 443), "proxy.example:3128");
	assert.equal(proxyFor(null, "node.example", 443, true), "plain.example:80");
	assert.equal(proxyFor(null, "a.internal.example", 443), undefined);
	for (const h of ["127.0.0.1", "localhost", "::1"]) assert.equal(proxyFor(null, h, 443), undefined, h);
	assert.equal(proxyFor(false, "node.example", 443), undefined);
	assert.equal(proxyFor("http://10.0.0.1:8080", "a.internal.example", 443), "10.0.0.1:8080");
	assert.equal(proxyFor("http://10.0.0.1:8080", "127.0.0.1", 443), undefined);
	// https://, user and path are not supported: no proxy instead of a wrong one
	for (const v of ["https://p.example:443", "http://u:pw@p.example:3128", "http://p.example:3128/x"]) {
		process.env.HTTPS_PROXY = v;
		assert.equal(proxyFor(null, "node.example", 443), undefined, v);
	}
});

test("CONNECT: TCP, /ws and /tls/ws through the proxy; NO_PROXY and loopback stay direct", async (t) => {
	clearEnv(t);
	const tcp = await tcpNode(t);
	const ws = await wsNode(t);
	const p = await testProxy(t);
	const via = `http://${p.addr}`;
	await echoVia(`/dns4/node.test/tcp/${tcp}`, via);
	await echoVia(`/dns4/node.test/tcp/${ws}/ws`, via);
	assert.deepEqual(p.seen, [`node.test:${tcp}`, `node.test:${ws}`]);
	await echoVia(`/ip4/127.0.0.1/tcp/${tcp}`, via);
	assert.equal(p.seen.length, 2, "loopback over the proxy");
	// from the environment
	setEnv(t, { HTTPS_PROXY: via, HTTP_PROXY: via });
	await echoVia(`/dns4/node.test/tcp/${tcp}`, null);
	assert.equal(p.seen.length, 3);
	setEnv(t, { NO_PROXY: "node.test" });
	await assert.rejects(echoVia(`/dns4/node.test/tcp/${tcp}`, null), (e) => !isAlligatorError(e, "proxy"));
	assert.equal(p.seen.length, 3, "NO_PROXY ignored");
	// TLS in the tunnel: name and certificate of node.test
	const wss = await wsNode(t, { cert: file("ws-leaf3.pem"), key: file("ws-leaf3-key.pem") });
	const target = webSocketTarget(parseMultiaddr(`/dns4/node.test/tcp/${wss}/tls/ws`));
	const c = serveRpc(await connectHello(wsOpener(target, { ca: [readFileSync(file("ws-ca3.pem"), "utf8")], proxy: via }), cfg, hello), undefined, {});
	t.after(() => closeRpc(c));
	assert.equal(await invokeName(c, "echo", ["tls"]), "tls");
	assert.equal(p.seen.at(-1), `node.test:${wss}`);
});

test("CONNECT refused or answered wrongly: a clear proxy error at once", async (t) => {
	clearEnv(t);
	for (const [mode, status] of [["refuse", 403], ["garbage", 0]] as const) {
		const p = await testProxy(t, mode);
		for (const ma of ["/dns4/node.test/tcp/1/ws", "/dns4/node.test/tcp/1/tls/ws", "/dns4/node.test/tcp/1"]) {
			const t0 = performance.now();
			await assert.rejects(echoVia(ma, `http://${p.addr}`), (e) => isAlligatorError(e, "proxy") && (e as { status?: number }).status === status, `${mode} ${ma}`);
			assert.ok(performance.now() - t0 < 2000, `${mode} ${ma} too slow`);
		}
	}
	// a proxy that does not answer: the timeout ends the wait
	const silent = await testProxy(t, "silent");
	const t0 = performance.now();
	await assert.rejects(connectProxy(silent.addr, "node.test", 443, 300), (e) => isAlligatorError(e, "proxy"));
	assert.ok(performance.now() - t0 < 2000);
});

test("pkarr relays: http:// goes to the proxy with the whole URL, https:// through a tunnel, loopback direct", async (t) => {
	clearEnv(t);
	const asked: string[] = [];
	const plain = `http://127.0.0.1:${await listen(t, createHttpServer((q, r) => (asked.push(`${q.method} ${q.url} ${q.headers.host}`), r.writeHead(204).end())))}`;
	await publishPkarr("http://pkarr.example:8080/r/", "x", new Uint8Array(100), undefined, plain);
	assert.deepEqual(asked.splice(0), ["PUT http://pkarr.example:8080/r/x pkarr.example:8080"]);
	const own = await listen(t, createHttpServer((q, r) => r.end(q.url)));
	assert.equal(new TextDecoder().decode(await fetchPkarr(`http://127.0.0.1:${own}`, "x", undefined, plain)), "/x");
	assert.deepEqual(asked, []);
	// the certificate counts for the name behind the tunnel
	const before = getCACertificates("default");
	t.after(() => setDefaultCACertificates(before));
	const relay = await listen(t, createHttpsServer({ cert: readFileSync(file("ws-leaf3.pem")), key: readFileSync(file("ws-leaf3-key.pem")) }, (q, r) => r.end(`tls ${q.url} ${q.headers.host}`)));
	const { addr, seen } = await testProxy(t);
	await assert.rejects(fetchPkarr(`https://node.test:${relay}`, "x", undefined, `http://${addr}`), /certificate/);
	setDefaultCACertificates([...before, readFileSync(file("ws-ca3.pem"), "utf8")]);
	assert.equal(new TextDecoder().decode(await fetchPkarr(`https://node.test:${relay}`, "x", undefined, `http://${addr}`)), `tls /x node.test:${relay}`);
	assert.deepEqual(seen, [`node.test:${relay}`, `node.test:${relay}`]);
	const refused = await testProxy(t, "refuse");
	await assert.rejects(fetchPkarr("https://pkarr.example", "x", undefined, `http://${refused.addr}`), /refused CONNECT with 403/);
	// the environment, and `false` past it
	setEnv(t, { HTTP_PROXY: plain });
	await publishPkarr("http://pkarr.example", "y", new Uint8Array(100));
	assert.equal(asked.length, 1);
	await assert.rejects(publishPkarr("http://pkarr.invalid", "y", new Uint8Array(100), AbortSignal.timeout(300), false));
	assert.equal(asked.length, 1);
});
