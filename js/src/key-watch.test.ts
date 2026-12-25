// A running node and its renewals.key (SPEC 2.6): a newer file is read without a new start, an
// older or broken one does no harm, excluded peers are cut off, and pkarr hears of the new key in
// time. Same cases in go/key_watch_test.go and rust/tests/key_watch.rs.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createIdentity } from "./identity.ts";
import { keyWatchTick, startKeyWatch, stopKeyWatch } from "./key-watch.ts";
import { netKey } from "./mdns.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { activeKey, type NodeKeys } from "./node-keys.ts";
import { findPkarr, servePkarrRelay } from "./pkarr-relay.ts";
import { createKeyRing, isExcluded, type KeyRing, loadKeyRing, makeRenewal, type RenewalChange, RENEWALS_FILE, resignRenewal, ringAt, saveKeyRing, takeRenewal } from "./renewals.ts";
import { createRoot } from "./roots.ts";
import { nodeConnect, nodeConns, nodeDial, runNode, type RunningNode } from "./run.ts";
import { acceptHello } from "./transport.ts";

const DAY = 86_400_000;
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(90), "classic");
const peer = (b: number) => createIdentity(seed(b), "classic").peerId;

function tempDir(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-watch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (await ok()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail(`not reached: ${what}`);
}

/** The ring with one more renewal: key `key`, made at `now`. */
function renewed(from: KeyRing, key: string, now: number, c: RenewalChange = {}): KeyRing {
	const r: KeyRing = { start: from.start, renewals: [...from.renewals], keys: new Map(from.keys) };
	assert.equal(takeRenewal(r, makeRenewal(r, { root }, now, c, key).entry, [key], now, () => true), "ok");
	return r;
}

test("a peer excluded while its handshake is still running does not stay connected", async (t) => {
	const dir = tempDir(t);
	writeFileSync(join(dir, "node.seed"), "01".repeat(32));
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], roots: [], mdns: false, local: false }));
	const n = await runNode(join(dir, "node.json"), { keyTickMs: 20 });
	t.after(() => n.close());
	let state = "";
	const server = createServer((s) => {
		// the node has checked the peer already; now it learns of the exclusion
		saveKeyRing(join(dir, RENEWALS_FILE), renewed(createKeyRing("one"), "two", Date.now(), { out: [peer(2)] }));
		s.on("error", () => {});
		setTimeout(() => {
			acceptHello(s, { handshake: { profile: "classic", appKey: "one", seed: seed(2) } }, { features: 0n, manifestHash: new Uint8Array(16), tokenRefs: [] }).then((c) => ((state = "open"), c.socket.on("close", () => (state = "closed"))), (e: Error) => (state = e.message));
		}, 200);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => server.close());
	await nodeDial(n, peer(2), [parseMultiaddr(`/ip4/127.0.0.1/tcp/${(server.address() as AddressInfo).port}`)]).catch(() => {});
	await until("the connection came about and is closed again", () => state === "closed");
	assert.equal(nodeConns(n, peer(2)).length, 0);
	await assert.rejects(nodeDial(n, peer(2), [parseMultiaddr("/ip4/127.0.0.1/tcp/1")]));
});

test("a newer renewals.key is taken over, an older one completed, a broken one ignored", (t) => {
	const file = join(tempDir(t), RENEWALS_FILE);
	let now = Date.now();
	const keys: NodeKeys = { ring: createKeyRing("one"), now: () => now };
	const calls: string[] = [];
	const w = startKeyWatch({ keys, file, changed: () => calls.push("changed"), names: () => calls.push("names"), tickMs: 1e9 });
	t.after(() => stopKeyWatch(w));
	const look = () => (keyWatchTick(w), calls.splice(0));
	assert.deepEqual(look(), []);
	const two = renewed(createKeyRing("one"), "two", now);
	saveKeyRing(file, two);
	assert.deepEqual(look(), ["changed"], "7 days before the switch nothing is published yet");
	assert.deepEqual(look(), []);
	assert.deepEqual(ringAt(keys.ring, now).accept, ["two", "one"]);
	now += 7 * DAY - 3_600_000;
	assert.deepEqual(look(), ["names"], "an hour before the switch");
	now += 3_600_000;
	assert.deepEqual(look(), ["names"], "the switch");
	assert.equal(activeKey(keys), "two");
	// two places have renewed: both count
	const three = renewed(two, "three", now, { fast: true });
	const other = renewed(two, "four", now + 1, { out: [peer(5)] });
	saveKeyRing(file, three);
	assert.deepEqual(look(), ["changed", "names"]);
	saveKeyRing(file, other);
	assert.deepEqual(look(), ["changed"]);
	assert.deepEqual(ringAt(keys.ring, now).accept, ["four", "three", "two", "one"]);
	assert.ok(isExcluded(keys.ring, peer(5)));
	assert.deepEqual(ringAt(loadKeyRing(file, "one"), now), ringAt(keys.ring, now), "the file has both");
	assert.deepEqual(look(), [], "the own file is nothing new");
	// a file from before gets back what is missing
	saveKeyRing(file, two);
	assert.deepEqual(look(), []);
	assert.deepEqual(ringAt(loadKeyRing(file, "one"), now), ringAt(keys.ring, now));
	const whole = readFileSync(file);
	for (const bad of [whole.subarray(0, 40), Buffer.alloc(0)]) {
		writeFileSync(file, bad);
		assert.deepEqual(look(), []);
	}
	rmSync(file);
	assert.deepEqual(look(), []);
	assert.equal(ringAt(keys.ring, now).accept.length, 4);
	// only signed once more: no other key, but the file is newer
	const again = { ...keys.ring, renewals: [...keys.ring.renewals] };
	assert.equal(takeRenewal(again, resignRenewal(again, { root }, now + 5), [], now + 5, () => true), "ok");
	saveKeyRing(file, again);
	assert.deepEqual(look(), ["changed"]);
});

test("a file replaced between loading and the start of the watch is not missed", (t) => {
	const file = join(tempDir(t), RENEWALS_FILE);
	const now = Date.now();
	const keys: NodeKeys = { ring: createKeyRing("one"), now: () => now };
	saveKeyRing(file, renewed(createKeyRing("one"), "two", now, { out: [peer(5)] }));
	let changed = 0;
	const w = startKeyWatch({ keys, file, changed: () => changed++, names: () => {}, tickMs: 1e9 });
	t.after(() => stopKeyWatch(w));
	keyWatchTick(w);
	assert.equal(changed, 1);
	assert.ok(isExcluded(keys.ring, peer(5)));
	keyWatchTick(w);
	assert.equal(changed, 1);
});

test("a running node takes a new key without a new start and closes the connection of an excluded peer", async (t) => {
	const relay = await servePkarrRelay({ host: "127.0.0.1", port: 0 });
	t.after(() => relay.close());
	const url = `http://127.0.0.1:${relay.port}`;
	let ahead = 0;
	const now = () => Date.now() + ahead;
	const node = async (n: number, json: object): Promise<{ n: RunningNode; file: string }> => {
		const dir = tempDir(t);
		writeFileSync(join(dir, "node.seed"), n.toString(16).padStart(2, "0").repeat(32));
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [], mode: "open", ...json }));
		const r = await runNode(join(dir, "node.json"), { dialLoopback: true, now, keyTickMs: 50 });
		t.after(() => r.close());
		return { n: r, file: join(dir, RENEWALS_FILE) };
	};
	const a = await node(1, { pkarr: [url], announce: ["/ip4/127.0.0.1/tcp/4101"] });
	const at = { addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${a.n.addresses[0]!.split(":").at(-1)}`)] };
	const [b, c] = [await node(2, {}), await node(3, {})];
	const reaches = (x: RunningNode) => nodeConnect(x, peer(1), at).then((conn) => !conn.closed, () => false);
	assert.deepEqual([await reaches(b.n), await reaches(c.n)], [true, true]);
	const found = (key: string) => findPkarr(url, peer(1), [netKey(key)], now()).then((x) => x.length);
	assert.deepEqual([await found("one"), await found("two")], [1, 0]);
	const ring = renewed(createKeyRing("one"), "two", now(), { fast: true, out: [peer(3)] });
	for (const x of [a, b]) saveKeyRing(x.file, ring);
	await until("the excluded one is cut off", () => a.n.conns(peer(3)).length === 0 && c.n.conns(peer(1)).length === 0);
	assert.equal(await reaches(c.n), false);
	assert.equal(b.n.conns(peer(1)).length, 1, "the others stay connected");
	await until("pkarr has it under the new key too", async () => (await found("two")) === 1);
	ahead = 2 * 3_600_000;
	await until("after the switch it is there under the new key", async () => (await found("two")) === 1);
	assert.equal(await reaches(b.n), true);
});
