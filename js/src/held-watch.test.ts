// Own tokens of a running node: read again from held/, reported before they end (PLANUNG SA2), and
// named as the reason when a peer does not let the node in (SA3).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { TOKEN_ENDS_SOON_S, type TokenEnd, tokenEndText } from "./held-watch.ts";
import { createIdentity, type PeerId, peerIdText } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { isCallError } from "./rpc-service.ts";
import { nodeCall, nodeConns, type RunningNode, type RunOptions, runNode } from "./run.ts";
import { tokenRef } from "./token.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const DAY = 86_400_000;
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;
const tokenFor = async (own: number, rights: string[], days = 30) => (await issueToken(root, { holder: peerOf(own), rights, expires: new Date(Date.now() + days * DAY) })) as TokenBundle;

async function node(t: T, own: number, opts: RunOptions = {}, tokens: TokenBundle[] = []): Promise<RunningNode & { held: string }> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-held-"));
	writeFileSync(join(dir, "node.seed"), `${own.toString(16).padStart(2, "0").repeat(32)}\n`);
	writeFileSync(
		join(dir, "node.json"),
		JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, connect: false, limits: { datalogTimeMs: 1000, admissionS: 1 }, roots: [rootIdText(root.rootId)] }),
	);
	for (const b of tokens) saveHeld(heldDir(join(dir, "node.json")), b);
	const n = await runNode(join(dir, "node.json"), { keyTickMs: 20, methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], ...opts });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { ...n, held: heldDir(join(dir, "node.json")) };
}

const at = (n: RunningNode) => ({ addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":")[1]}`)] });

async function until(what: string, f: () => unknown): Promise<void> {
	for (const end = Date.now() + 5000; !(await f()); await new Promise((r) => setTimeout(r, 10))) assert.ok(Date.now() < end, what);
}

test("a token another program puts into held/ counts at once, also on an open connection (SA2)", async (t) => {
	// the token of another instance of the service is in the same folder: b does not take it (SA5)
	const b = await node(t, 3, {}, [await tokenFor(9, ["x"])]);
	const a = await node(t, 2, {}, [await tokenFor(2, ["admin.tokens.ls"])]);
	const refs = async () => (await nodeCall(a, b.peerId, "admin.tokens.ls", [], at(b))) as Uint8Array[];
	assert.equal((await refs()).length, 0);
	const conn = nodeConns(a, b.peerId)[0];
	await assert.rejects(nodeCall(a, b.peerId, "echo", [1]), (e) => isCallError(e, 403));
	saveHeld(a.held, await tokenFor(2, ["echo"]));
	await until("the second token", () => nodeCall(a, b.peerId, "echo", [1]).catch(() => undefined));
	assert.equal(nodeConns(a, b.peerId)[0], conn, "over the same connection");
	// gone from the folder: not shown any more
	const own = await tokenFor(3, ["x"]);
	saveHeld(b.held, own);
	await until("b reads its own", async () => (await refs()).length > 0);
	assert.deepEqual((await refs()).map(toHex), [toHex(tokenRef(own.token))]);
	rmSync(join(b.held, toHex((await refs())[0]!)));
	await until("b forgets it", async () => (await refs()).length === 0);
});

test("a token that ends is reported once before and once afterwards, and in admin.status (SA2)", async (t) => {
	let now = Date.now();
	const told: TokenEnd[] = [];
	const a = await node(t, 2, { now: () => now, onTokenEnds: (e) => void told.push(e) });
	const b = await node(t, 3, {}, [await tokenFor(3, ["admin.status"], 80)]);
	const [long, short] = [await tokenFor(2, ["echo"], 80), await tokenFor(2, ["echo"], 20)];
	saveHeld(a.held, long);
	saveHeld(a.held, short);
	const status = async () => ((await nodeCall(b, a.peerId, "admin.status", [], at(a))) as { "tokens-end": { ref: Uint8Array; until: number }[] })["tokens-end"];
	assert.deepEqual(await status(), []);
	// one minute more: the tokens are younger than `now`, by as much as the nodes took to start
	now += 20 * DAY - TOKEN_ENDS_SOON_S * 1000 + 60_000;
	await until("reported", () => told.length);
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(told.length, 1);
	assert.deepEqual(told[0]!.ref, tokenRef(short.token));
	assert.match(tokenEndText(told[0]!), /^a token of this node is valid until \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
	assert.equal(tokenEndText({ ...told[0]!, until: 1_800_000_000, peer: peerOf(3) }), `a token of this node for ${peerIdText(peerOf(3))} is valid until 2027-01-15T08:00:00Z`);
	assert.deepEqual((await status()).map((x) => ({ ...x })), [{ ref: told[0]!.ref, until: told[0]!.until }]);
	now += TOKEN_ENDS_SOON_S * 1000;
	await until("ended", () => told.length === 2);
	assert.equal(told[1]!.until, told[0]!.until);
});

test("without a token that holds the error says so (SA3)", async (t) => {
	const b = await node(t, 3);
	const a = await node(t, 2);
	const says = (code: number, text: RegExp) => (e: unknown) => isCallError(e, code) && text.test(e.message);
	await assert.rejects(nodeCall(a, b.peerId, "echo", [1], at(b)), says(502, /502: this node has no token for this peer$/));
	const c = await node(t, 4, {}, [await tokenFor(4, ["echo"], -1)]);
	await assert.rejects(nodeCall(c, b.peerId, "echo", [1], at(b)), says(403, /403: the token of this node for this peer has ended$/));
});
