// Browser entry (PLANUNG WS.8, WS19–WS21): import graph without Node and Biscuit, address
// choice, and connectBrowser with Node's built-in WebSocket against real nodes (classic and pq,
// call, stream with credits, cancellation 499, relay over /ws).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildBrowser } from "./bin/build-browser.ts";
import { test } from "node:test";
import { browserAddrs, browserWsOpener, connectBrowser, identityPeerId, throwawayIdentity, WS_SEND_HIGH, type BrowserIdentity } from "./browser.ts";
import { createIdentity, parsePeerIdText, peerIdText, type Profile } from "./identity.ts";
import { KIND } from "./manifest.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createRoot, issueToken, rootIdText, tokenText } from "./roots.ts";
import { closeRpc, describe, invokeName, openStreamName, streamCloseSend, streamRecv, streamResult, streamSend, type ServiceMethod } from "./rpc.ts";
import { runNode } from "./run.ts";
import { ticketText } from "./ticket.ts";
import type { TokenBundle } from "./token.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const roots = { classic: createRoot(seed(7), "classic"), pq: createRoot(seed(8), "pq") };
const EXP = new Date(Date.now() + 30 * 86_400_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runtime imports of a module (type-only ones are stripped and do not count). */
function imports(file: URL): string[] {
	const src = readFileSync(file, "utf8");
	return [...src.matchAll(/^(?:import|export)\s[^;]*?\sfrom\s+"([^"]+)"/gms)].filter((m) => !/^(?:import|export)\s+type\s/.test(m[0])).map((m) => m[1]!);
}

test("browser.ts: import graph without node: and without biscuit-wasm (WS21)", () => {
	const seen = new Set<string>();
	const outside = new Set<string>();
	const todo = [new URL("./browser.ts", import.meta.url)];
	while (todo.length) {
		const f = todo.pop()!;
		if (seen.has(f.href)) continue;
		seen.add(f.href);
		for (const d of imports(f)) {
			if (d.startsWith("./") || d.startsWith("../")) todo.push(new URL(d, f));
			else outside.add(d);
		}
	}
	const bad = [...outside].filter((d) => !d.startsWith("@noble/"));
	assert.deepEqual(bad, [], "only @noble packages outside");
	assert.ok(seen.size > 10, "the graph was followed");
	for (const f of seen) assert.doesNotMatch(f, /biscuit|authorizer|transport\.ts|relay\.ts|websocket\.ts/);
});

test("build:browser: .js without types, the @noble files that are reached, import map", async (t) => {
	const out = mkdtempSync(join(tmpdir(), "alligator-browser-build-"));
	t.after(() => rmSync(out, { recursive: true, force: true }));
	const r = buildBrowser(out);
	assert.ok(r.modules > 10 && r.vendor > 5);
	const map = JSON.parse(readFileSync(join(out, "importmap.json"), "utf8")) as { imports: Record<string, string> };
	assert.equal(map.imports["@noble/hashes/"], "./vendor/@noble/hashes/");
	const js = readFileSync(join(out, "alligator", "browser.js"), "utf8");
	assert.doesNotMatch(js, /from "\.\/[^"]+\.ts"/, "relative imports end in .js");
	assert.doesNotMatch(js, /: Promise<RpcConn>/, "types are gone");
	assert.ok(existsSync(join(out, "vendor", "@noble", "post-quantum", "ml-kem.js")));
	// every module loads (bare @noble names resolve here from node_modules next to it, in the page by the import map)
	const copy = join(dirname(fileURLToPath(import.meta.url)), "..", "dist-browser-test");
	rmSync(copy, { recursive: true, force: true });
	t.after(() => rmSync(copy, { recursive: true, force: true }));
	buildBrowser(copy);
	const m = (await import(pathToFileURL(join(copy, "alligator", "browser.js")).href)) as Record<string, unknown>;
	assert.equal(typeof m.connectBrowser, "function");
	assert.equal(typeof m.storedIdentity, "function");
});

test("browserAddrs: only /ws and /tls/ws, /ws from https only to loopback, relayed ones last (WS19)", () => {
	const p = peerIdText(createIdentity(seed(3), "classic").peerId);
	const a = [
		`/ip4/10.0.0.1/tcp/4100`,
		`/ip4/10.0.0.1/tcp/4100/ws/alg-relay/${p}`,
		`/ip4/10.0.0.1/tcp/80/ws`,
		`/dns/node.example/tcp/443/tls/ws`,
		`/ip4/127.0.0.1/tcp/80/ws`,
		`/dns/localhost/tcp/81/ws`,
		`/ip4/10.0.0.1/tcp/443/tls/ws/alg-relay/${p}`,
	].map(parseMultiaddr);
	const text = (l: Uint8Array[]) => l.map(multiaddrText);
	assert.deepEqual(text(browserAddrs(a, false)), [
		"/ip4/10.0.0.1/tcp/80/ws",
		"/dns/node.example/tcp/443/tls/ws",
		"/ip4/127.0.0.1/tcp/80/ws",
		"/dns/localhost/tcp/81/ws",
		`/ip4/10.0.0.1/tcp/4100/ws/alg-relay/${p}`,
		`/ip4/10.0.0.1/tcp/443/tls/ws/alg-relay/${p}`,
	]);
	assert.deepEqual(text(browserAddrs(a, true)), ["/dns/node.example/tcp/443/tls/ws", "/ip4/127.0.0.1/tcp/80/ws", "/dns/localhost/tcp/81/ws", `/ip4/10.0.0.1/tcp/443/tls/ws/alg-relay/${p}`]);
});

test("browserWsOpener: above 256 KB in bufferedAmount messages wait, the end follows them (3.1)", async (t) => {
	const sent: number[] = [];
	let closed: number | undefined;
	let buffered = 0;
	class FakeWs {
		static OPEN = 1;
		readyState = 0;
		binaryType = "";
		onopen?: () => void;
		onclose?: () => void;
		onmessage?: unknown;
		onerror?: unknown;
		get bufferedAmount() {
			return buffered;
		}
		send(m: Uint8Array) {
			sent.push(m.length);
			buffered += m.length;
		}
		close(code?: number) {
			closed = code ?? 1005;
		}
	}
	let ws: FakeWs | undefined;
	const real = globalThis.WebSocket;
	globalThis.WebSocket = function (this: FakeWs) {
		ws = new FakeWs();
		return ws;
	} as unknown as typeof WebSocket;
	Object.assign(globalThis.WebSocket, { OPEN: 1 });
	t.after(() => (globalThis.WebSocket = real));
	const s = browserWsOpener("ws://x").open();
	const frame = (n: number) => {
		const f = new Uint8Array(2 + n);
		f[0] = n >>> 8;
		f[1] = n & 0xff;
		return f;
	};
	for (let i = 0; i < 6; i++) s.write(frame(60_000));
	s.end();
	assert.deepEqual(sent, [], "nothing before open");
	ws!.readyState = 1;
	ws!.onopen!();
	// 5 × 60000 = 300000: the fifth goes out at 240000, the sixth waits
	assert.equal(sent.length, 5);
	assert.equal(buffered > WS_SEND_HIGH, true);
	assert.equal(closed, undefined, "the end waits for the held messages");
	buffered = 0; // drained
	await sleep(30);
	assert.equal(sent.length, 6);
	assert.equal(closed, 1000);
});

test("identity: throwaway seeds differ, the peer ID follows the profile (WS20)", () => {
	const a = throwawayIdentity();
	const b = throwawayIdentity();
	assert.equal(a.seed.length, 32);
	assert.notDeepEqual(a.seed, b.seed);
	assert.equal(identityPeerId({ seed: seed(4) }, "classic"), peerIdText(createIdentity(seed(4), "classic").peerId));
	assert.equal(parsePeerIdText(identityPeerId(a)).length, parsePeerIdText(identityPeerId(b, "pq")).length);
});

let canceled = 0;
const methods: ServiceMethod[] = [
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{
		name: "wait",
		id: 9,
		handler: (_c, signal) =>
			new Promise((_, reject) =>
				signal.addEventListener("abort", () => {
					canceled++;
					reject(new Error("aborted"));
				}),
			),
	},
	{
		name: "double",
		id: 10,
		kind: KIND.duplex,
		stream: async (_c, input, output) => {
			let n = 0;
			for await (const v of input) {
				await output((v as number) * 2);
				n++;
			}
			return n;
		},
	},
];

async function node(t: T, profile: Profile, json: Record<string, unknown>, own = 2, held: TokenBundle[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-browser-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	for (const b of held) saveHeld(heldDir(join(dir, "node.json")), b);
	const cfg = { v: 1, seed: "node.seed", appKey: "test", profile, listen: ["/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0/ws"], mdns: false, local: false, roots: [rootIdText(roots[profile].rootId)], limits: { datalogTimeMs: 1000 }, ...json };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	const n = await runNode(join(dir, "node.json"), { methods });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

async function token(profile: Profile, id: BrowserIdentity | number, rights: string[]): Promise<TokenBundle> {
	const s = typeof id === "number" ? seed(id) : id.seed;
	return (await issueToken(roots[profile], { holder: createIdentity(s, profile).peerId, rights, expires: EXP })) as TokenBundle;
}

const wsPort = (n: { webSockets: string[] }) => Number(/:(\d+)\//.exec(n.webSockets[0]!)![1]);

for (const profile of ["classic", "pq"] as const) {
	test(`connectBrowser (${profile}): ticket and token text, call, $describe, stream with credits, cancellation 499`, async (t) => {
		const n = await node(t, profile, {});
		const me = throwawayIdentity();
		const ticket = ticketText({ peerId: n.peerId, addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${wsPort(n)}/ws`), parseMultiaddr(`/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":")[1]}`)] });
		const tok = tokenText(await token(profile, me, ["echo", "wait", "double"]));
		const c = await connectBrowser({ appKey: "test", ticket, tokens: [tok], identity: me });
		t.after(() => closeRpc(c));
		assert.equal(peerIdText(c.sc.remotePeerId!), peerIdText(n.peerId));
		assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
		assert.ok(await describe(c), "$describe answers");
		// more items than the credits of one window (5.3): flow goes on
		const s = await openStreamName(c, "double", []);
		const got: number[] = [];
		const reader = (async () => {
			for (;;) {
				const r = await streamRecv(s);
				if (r.done) return;
				got.push(r.value as number);
			}
		})();
		for (let i = 0; i < 200; i++) await streamSend(s, i);
		streamCloseSend(s);
		await reader;
		assert.equal(await streamResult(s), 200);
		assert.deepEqual(got, Array.from({ length: 200 }, (_, i) => i * 2));
		// cancellation: the caller stops at once, the node answers the CANCEL with 499 and its handler sees the abort
		const before = canceled;
		const ac = new AbortController();
		const p = invokeName(c, "wait", [], ac.signal);
		await sleep(50);
		ac.abort();
		await assert.rejects(p, (e) => (e as Error).name === "AbortError");
		for (let i = 0; i < 50 && canceled === before; i++) await sleep(20);
		assert.equal(canceled, before + 1);
	});
}

test("connectBrowser: without a WebSocket address it fails at once", async () => {
	const p = peerIdText(createIdentity(seed(3), "classic").peerId);
	await assert.rejects(connectBrowser({ appKey: "test", peer: p, addrs: ["/ip4/127.0.0.1/tcp/1"] }), /no address a browser can dial/);
});

test("connectBrowser over a relay reached by /ws (13.3)", async (t) => {
	const r = await node(t, "classic", { relay: { serve: true } });
	const relayTcp = `/ip4/127.0.0.1/tcp/${r.addresses[0]!.split(":")[1]}/alg-relay/${r.peer}`;
	// B holds a reservation over TCP; the browser comes over the relay's WebSocket
	const b = await node(t, "classic", { relay: { use: [relayTcp] }, listen: ["/ip4/127.0.0.1/tcp/0"] }, 31, [await token("classic", 31, ["node.relay.reserve", "node.relay.accept"])]);
	const me = throwawayIdentity();
	const tokens = [await token("classic", me, ["node.relay.connect", "echo"])];
	const viaWs = `/ip4/127.0.0.1/tcp/${wsPort(r)}/ws/alg-relay/${r.peer}`;
	let c;
	for (let i = 0; i < 100 && !c; i++) {
		// until the reservation holds
		c = await connectBrowser({ appKey: "test", peer: b.peerId, addrs: [viaWs], tokens, identity: me }).catch(async () => {
			await sleep(50);
			return undefined;
		});
	}
	assert.ok(c, "over the relay");
	t.after(() => closeRpc(c));
	assert.equal(await invokeName(c, "echo", ["through"]), "through");
});
