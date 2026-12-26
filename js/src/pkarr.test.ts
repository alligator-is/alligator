import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromHex, toHex } from "./bytes.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { netKey } from "./mdns.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { pkarrKey, pkarrSignable, z32Decode, z32Encode } from "./pkarr.ts";
import { createPkarr, fetchPkarr, findPkarr, handToRelays, openPkarr, pkarrDays, pkarrName, publishPkarr, servePkarrRelay, startPkarrLoop } from "./pkarr-relay.ts";
import { runNode } from "./run.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/pkarr.json", import.meta.url), "utf8"));
const idOf = (seed: string, profile: Profile) => createIdentity(fromHex(seed), profile);

test("vectors: z-base32, name, key, BEP44 form", () => {
	for (const c of v.z32) {
		assert.equal(z32Encode(fromHex(c.hex)), c.z32);
		assert.equal(toHex(z32Decode(c.z32)!), c.hex);
	}
	for (const c of v.z32Invalid) assert.equal(z32Decode(c.text), undefined, c.what);
	for (const c of v.identity) {
		const p = idOf(c.seed, c.profile).peerId;
		assert.equal(pkarrName(netKey(c.appKey), p, c.day), c.name);
		assert.equal(toHex(pkarrKey(netKey(c.appKey), p)), c.key);
	}
	for (const c of v.days) assert.deepEqual(pkarrDays(c.nowMs), c.days);
	for (const c of v.signable) assert.equal(toHex(pkarrSignable(c.timestampUs, fromHex(c.packet))), c.hex);
});

test("vectors: create and open", () => {
	for (const c of v.create) {
		const p = createPkarr(idOf(c.seed, c.profile), netKey(c.appKey), c.addrs.map(parseMultiaddr), c.timestampUs, fromHex(c.nonce));
		assert.deepEqual({ name: p.name, payload: toHex(p.payload) }, { name: c.name, payload: c.payload }, c.what);
	}
	for (const c of v.open) {
		const r = openPkarr(fromHex(c.payload), idOf(c.seed, c.profile).peerId, netKey(c.appKey), c.nowUs, c.day);
		assert.deepEqual("error" in r ? { error: r.error } : { addrs: r.addrs.map(multiaddrText) }, c.error ? { error: c.error } : { addrs: c.addrs }, c.what);
	}
});

test("relay on loopback: publish, find under today and yesterday, reject older", async () => {
	const relay = await servePkarrRelay({ host: "127.0.0.1", port: 0 });
	const url = `http://127.0.0.1:${relay.port}/`;
	try {
		const id = idOf("02".repeat(32), "classic");
		const [kNet, other] = [netKey("test"), netKey("other")];
		const day = 20_000;
		const midnight = day * 86_400_000;
		const nonce = new Uint8Array(12);
		const entry = (ms: number, addr: string) => createPkarr(id, kNet, [parseMultiaddr(addr)], ms * 1000, nonce);
		const find = async (ms: number, keys = [kNet]) => (await findPkarr(url, id.peerId, keys, ms)).map(multiaddrText);
		assert.deepEqual(await find(midnight), []);
		const late = entry(midnight - 60_000, "/ip4/203.0.113.9/tcp/4100");
		await publishPkarr(url, late.name, late.payload);
		await publishPkarr(url, late.name, late.payload); // same payload once more: ok
		const older = entry(midnight - 61_000, "/ip4/203.0.113.9/tcp/4100");
		assert.equal(older.name, late.name);
		await assert.rejects(publishPkarr(url, older.name, older.payload), /409/);
		await assert.rejects(publishPkarr(url, pkarrName(other, id.peerId, day - 1), late.payload), /400/);
		assert.deepEqual(await fetchPkarr(url, late.name), late.payload);
		// in the first hour of a day the entry of the day before still counts, the newer one wins
		assert.deepEqual(await find(midnight + 1000), ["/ip4/203.0.113.9/tcp/4100"]);
		assert.deepEqual(await find(midnight + 3_600_000), []);
		const today = entry(midnight + 60_000, "/ip4/203.0.113.10/tcp/4100");
		assert.notEqual(today.name, late.name);
		await publishPkarr(url, today.name, today.payload);
		assert.deepEqual(await find(midnight + 120_000), ["/ip4/203.0.113.10/tcp/4100"]);
		// who does not know the network key finds nothing; an older key is asked after the new one (2.6)
		assert.deepEqual(await find(midnight + 120_000, [other]), []);
		assert.deepEqual(await find(midnight + 120_000, [other, kNet]), ["/ip4/203.0.113.10/tcp/4100"]);
	} finally {
		await relay.close();
	}
});

/** An HTTP server that answers as the test wants. */
async function http(t: TestContext, on: (q: IncomingMessage, r: ServerResponse) => void): Promise<string> {
	const s = createServer(on);
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	t.after(() => (s.closeAllConnections(), s.close()));
	return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

test("a relay gets no more memory than an entry needs, and sends nobody elsewhere", async (t) => {
	let sent = 0;
	let elsewhere = 0;
	const endless = await http(t, (_q, r) => {
		const more = () => {
			if (r.destroyed || sent > 50_000_000) return;
			sent += 65_536;
			r.write(Buffer.alloc(65_536), more);
		};
		more();
	});
	await assert.rejects(fetchPkarr(endless, "x"), /too long/);
	assert.ok(sent < 10_000_000, `${sent} bytes`);
	const other = await http(t, (_q, r) => (elsewhere++, r.end("x")));
	const redirect = await http(t, (_q, r) => r.writeHead(302, { location: other }).end());
	await assert.rejects(fetchPkarr(redirect, "x"));
	await assert.rejects(publishPkarr(redirect, "x", new Uint8Array(100)));
	assert.equal(elsewhere, 0);
});

test("one relay that fails keeps the entry from no other, and the node tries again soon", async (t) => {
	let up = false;
	const got: string[] = [];
	const good = await http(t, (q, r) => (got.push(q.url!), r.writeHead(204).end()));
	const bad = await http(t, (_q, r) => r.writeHead(up ? 204 : 500).end());
	const entries = [{ name: "a", payload: new Uint8Array(100) }, { name: "b", payload: new Uint8Array(100) }];
	await assert.rejects(handToRelays([bad, "http://127.0.0.1:1", good], entries), (e: Error) => e.message.includes(`pkarr relay ${bad}: 500`) && e.message.includes("pkarr relay http://127.0.0.1:1: "));
	assert.deepEqual(got, ["/a", "/b"]);
	const loop = startPkarrLoop(() => handToRelays([bad, good], entries), 20);
	t.after(loop.stop);
	assert.match((await loop.first)!, /500/);
	up = true;
	const n = got.length;
	// as long as a slow computer needs; only then the time in which nothing more may come
	for (const end = Date.now() + 10_000; got.length < n + 2 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(got.length, n + 2, "once more, then after the usual time");
	loop.stop();
	assert.equal(await startPkarrLoop(async () => {}).first, undefined);
});

test("a node starts also if a pkarr relay does not answer", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alg-pkarr-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "01".repeat(32));
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", mode: "open", mdns: false, local: false, listen: ["/ip4/127.0.0.1/tcp/0"], pkarr: ["http://127.0.0.1:1"] }));
	const n = await runNode(join(dir, "node.json"));
	t.after(() => n.close());
	assert.ok(n.addresses.length === 1 && n.discovery.includes("pkarr"));
	assert.match(n.pkarrError!, /^pkarr relay http:\/\/127\.0\.0\.1:1: /);
});
