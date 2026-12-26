import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, peerIdText } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { checkPeerAddr, dialTarget, HAPPY_EYEBALLS_MS, multiaddrText, parseMultiaddr, webSocketTarget } from "./multiaddr.ts";
import { connectAddrs } from "./dial.ts";
import type { HandshakeConfig } from "./noise.ts";
import { closeRpc, createService, type RpcConn } from "./rpc.ts";
import { close } from "./transport.ts";

type Vectors = {
	valid: Array<{ text: string; hex: string; dial: string; ws?: string; peer: boolean }>;
	aliases: Array<{ text: string; canonical: string }>;
	invalid_texts: Array<{ text: string; reason: string }>;
	invalid_bytes: Array<{ hex: string; reason: string }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/multiaddr.json", import.meta.url), "utf8")) as Vectors;

/** Notation of the vectors: network and address like Go net.JoinHostPort. */
function dialText(b: Uint8Array): string {
	try {
		const t = dialTarget(b);
		const a = t.address;
		if ("path" in a) return `unix ${a.path}`;
		return `${t.network} ${a.host.includes(":") ? `[${a.host}]` : a.host}:${a.port}`;
	} catch {
		return "";
	}
}

test("multiaddr: vectors", () => {
	for (const x of v.valid) {
		const b = parseMultiaddr(x.text);
		assert.equal(toHex(b), x.hex, x.text);
		assert.equal(multiaddrText(b), x.text);
		assert.equal(dialText(b), x.dial, x.text);
		let ws: string | undefined;
		try {
			const t = webSocketTarget(b);
			ws = `${t.network} ${t.url}`;
		} catch {
			ws = undefined;
		}
		assert.equal(ws, x.ws, x.text);
		if (x.peer) checkPeerAddr(b);
		else assert.throws(() => checkPeerAddr(b), (e) => isAlligatorError(e, "multiaddr"), x.text);
	}
	for (const x of v.aliases) assert.equal(multiaddrText(parseMultiaddr(x.text)), x.canonical, x.text);
	for (const x of v.invalid_texts) assert.throws(() => parseMultiaddr(x.text), (e) => isAlligatorError(e, "multiaddr"), `${JSON.stringify(x.text)}: ${x.reason}`);
	for (const x of v.invalid_bytes) assert.throws(() => multiaddrText(fromHex(x.hex)), (e) => isAlligatorError(e, "multiaddr"), `${x.hex}: ${x.reason}`);
});

const seed = (b: number) => new Uint8Array(32).fill(b);
const cfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const ma = (port: number) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`);
type T = { after: (f: () => void) => void };

async function listen(t: T, s: ReturnType<typeof createServer>): Promise<number> {
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	t.after(() => s.close());
	return (s.address() as AddressInfo).port;
}

test("connectAddrs: Happy Eyeballs with 250 ms delay", async (t) => {
	const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }]);
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, onConn: (c) => conns.push(c) });
	const port = await listen(t, node);
	t.after(() => conns.forEach(closeRpc));
	// accepts and never answers
	const held: Socket[] = [];
	const silent = await listen(
		t,
		createServer((s) => {
			held.push(s);
			s.resume(); // reads and discards: that way the socket reports the remote side closing
		}),
	);
	t.after(() => held.forEach((s) => s.destroy()));
	// accepts and closes immediately (a refused connect takes up to 2 s on Windows depending on the runtime)
	const refused = await listen(t, createServer((s) => s.destroy()));
	const local = { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] };

	// The first attempt hangs: the second starts after 250 ms and wins.
	let t0 = performance.now();
	let sc = await connectAddrs([ma(silent), ma(port)], cfg, local);
	let d = performance.now() - t0;
	assert.ok(d >= HAPPY_EYEBALLS_MS - 5 && d < 5000, `duration ${d}`);
	close(sc);
	// The hanging attempt is aborted right after the win, not only after the handshake deadline.
	await Promise.race([
		new Promise((r) => (held[0]!.closed ? r(null) : held[0]!.once("close", r))),
		new Promise((_, rej) => setTimeout(() => rej(new Error("remaining attempt not aborted")), 2000)),
	]);
	held.forEach((s) => s.destroy());

	// Abort from outside: all attempts end immediately
	const ac = new AbortController();
	const p = connectAddrs([ma(silent)], cfg, local, undefined, ac.signal);
	setTimeout(() => ac.abort(), 50);
	t0 = performance.now();
	await assert.rejects(p, (e) => isAlligatorError(e, "handshake"));
	assert.ok(performance.now() - t0 < 1000);
	await assert.rejects(connectAddrs([ma(port)], cfg, local, undefined, AbortSignal.abort()), (e) => isAlligatorError(e, "handshake"));
	held.forEach((s) => s.destroy());

	// Not dialable and closed immediately: the next attempt starts immediately.
	const quic = ["", `/alg-relay/${peerIdText(cfg.remote!)}`].map((s) => parseMultiaddr(`/ip4/127.0.0.1/udp/${port}/quic-v1${s}`));
	t0 = performance.now();
	sc = await connectAddrs([parseMultiaddr("/tcp/1"), ...quic, ma(refused), ma(port)], cfg, local, 2000);
	d = performance.now() - t0;
	assert.ok(d < 1500, `duration ${d}, after an error the next attempt should start immediately (delay here 2 s)`);
	close(sc);

	// Wrong node at the address, not dialable, empty
	const other = { ...cfg, remote: createIdentity(seed(9), "classic").peerId };
	await assert.rejects(connectAddrs([ma(port)], other, local));
	await assert.rejects(connectAddrs([parseMultiaddr("/ip4/1.2.3.4")], cfg, local), (e) => isAlligatorError(e, "multiaddr"));
	for (const a of quic) await assert.rejects(connectAddrs([a], cfg, local), (e) => isAlligatorError(e, "multiaddr") && /not dialable/.test((e as Error).message));
	await assert.rejects(connectAddrs([], cfg, local), (e) => isAlligatorError(e, "multiaddr"));
});

test("a local path never leads to another machine (IN10)", () => {
	const path = (s: string) => (dialTarget(parseMultiaddr(`/unix/${s}`)).address as { path: string }).path;
	assert.equal(path("\\\\.\\pipe\\alligator-1"), "\\\\.\\pipe\\alligator-1");
	assert.equal(path("run/node.sock"), "/run/node.sock");
	const other = ["\\\\host\\pipe\\x", "/host/pipe/x", "\\\\.\\UNC\\host\\pipe\\x", "\\\\.\\pipe\\..\\UNC\\host\\pipe\\x", "\\\\.\\pipe\\a/../x", "\\\\?\\UNC\\host\\pipe\\x", "\\\\.\\pipe\\"];
	for (const s of other) assert.throws(() => path(s), (e) => isAlligatorError(e, "multiaddr") && /not dialable/.test(e.message), s);
});
