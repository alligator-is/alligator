// Search order, times of publishing and dht.cache against the independent model
// (vectors/dht-search.json, SPEC 2.4).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { decodeDhtCache, type DhtCached, dhtCacheMerge, encodeDhtCache, loadDhtCache, saveDhtCache } from "./dht-cache.ts";
import { dhtRetryMs, dhtScheduleChanged, dhtScheduleDone, dhtScheduleDue, type DhtSchedule, dhtSearchDays, dhtStartRetryMs } from "./dht-schedule.ts";
import { createDhtSearch, dhtBucketTarget, dhtSearchAnswered, dhtSearchDone, dhtSearchFailed, dhtSearchFound, dhtSearchNext, dhtSearchSlow } from "./dht-search.ts";
import { dhtCommonBits, type DhtNode } from "./dht-table.ts";
import { ipText } from "./dht-service.ts";
import { ipBytes } from "./mdns.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/dht-search.json", import.meta.url), "utf8"));
/** `<id>` has port 4100, or `<id>@<port>`. */
function node(text: string): DhtNode {
	const [id, port = "4100"] = text.split("@");
	return { id: fromHex(id!), peerId: fromHex(id!), ip: fromHex("cb007101"), port: Number(port), tcpPort: null };
}
const ids = (nodes: DhtNode[]) => nodes.map((n) => toHex(n.id) + (n.port === 4100 ? "" : `@${n.port}`));

test("order and end of a search, also on separate paths (vectors)", () => {
	for (const c of [...v.searches, ...v.pathSearches]) {
		const s = createDhtSearch(fromHex(c.target), fromHex(c.self), c.start.map(node), c.paths);
		c.steps.forEach((st: any, i: number) => {
			if (st.event === "answered") dhtSearchAnswered(s, node(st.id), st.named.map(node));
			if (st.event === "slow") dhtSearchSlow(s, node(st.id));
			if (st.event === "failed") dhtSearchFailed(s, node(st.id));
			assert.deepEqual({ ask: ids(dhtSearchNext(s)), done: dhtSearchDone(s) }, { ask: st.ask, done: st.done }, `${c.name}, step ${i}`);
		});
		assert.deepEqual(ids(dhtSearchFound(s)), c.found, c.name);
	}
});

test("few of one subnet: attackers with many IDs near the target do not take every place (vectors, DX1)", () => {
	const at = (text: string): DhtNode => {
		const [id, ip] = text.split(" ");
		return { ...node(id!), ip: ipBytes(ip!)! };
	};
	const texts = (nodes: DhtNode[]) => nodes.map((n) => `${toHex(n.id)} ${ipText(n.ip)}`);
	for (const c of v.subnetSearches) {
		const s = createDhtSearch(fromHex(c.target), fromHex(c.self), c.start.map(at), c.paths, c.perSubnet);
		c.steps.forEach((st: any, i: number) => {
			if (st.event === "answered") dhtSearchAnswered(s, at(st.id), st.named.map(at));
			if (st.event === "slow") dhtSearchSlow(s, at(st.id));
			if (st.event === "failed") dhtSearchFailed(s, at(st.id));
			assert.deepEqual({ ask: texts(dhtSearchNext(s)), done: dhtSearchDone(s) }, { ask: st.ask, done: st.done }, `${c.name}, step ${i}`);
		});
		assert.deepEqual(texts(dhtSearchFound(s)), c.found, c.name);
	}
});

test("targets in the range of a bucket (vectors)", () => {
	for (const [self, bucket, random, target] of v.buckets) {
		const t = dhtBucketTarget(fromHex(self), bucket, fromHex(random));
		assert.equal(toHex(t), target);
		assert.equal(dhtCommonBits(fromHex(self), t), bucket);
	}
});

test("times of publishing (vectors)", () => {
	for (const c of v.schedules) {
		const s: DhtSchedule = new Map();
		c.steps.forEach((st: any, i: number) => {
			const at = `${c.name}, step ${i}`;
			if (st.event === "due") assert.equal(dhtScheduleDue(s, st.now, st.random) ?? null, st.day, at);
			if (st.event === "done") dhtScheduleDone(s, st.day, st.now, st.ok);
			if (st.event === "changed") dhtScheduleChanged(s, st.now, st.random);
			const days = [...s].sort(([a], [b]) => a - b).map(([day, e]) => [day, e.due, e.fails, e.out]);
			assert.deepEqual(days, st.days, at);
		});
	}
	for (const [now, days] of v.searchDays) assert.deepEqual(dhtSearchDays(now), days);
	assert.deepEqual([1, 2, 3, 4, 5, 6, 100].map((n) => dhtRetryMs(n) / 60_000), [1, 2, 4, 8, 10, 10, 10]);
	for (const [fails, ms] of v.startRetries) assert.equal(dhtStartRetryMs(fails), ms, `attempt ${fails}`);
});

const cachedOf = (rows: [string, string, number, number][]): DhtCached[] => rows.map(([peer, ip, port, seen]) => ({ peerId: fromHex(peer), ip: fromHex(ip), port, seen }));
const rowsOf = (list: DhtCached[]) => list.map((c) => [toHex(c.peerId), toHex(c.ip), c.port, c.seen]);

test("dht.cache: contacts and form (vectors)", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-dht-cache-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "dht.cache");
	for (const c of v.caches) {
		const merged = dhtCacheMerge(cachedOf(c.table), cachedOf(c.before), c.now);
		assert.deepEqual(rowsOf(merged), c.merged, c.name);
		assert.equal(toHex(encodeDhtCache(merged)), c.file, c.name);
		assert.deepEqual(rowsOf(decodeDhtCache(fromHex(c.file))), c.merged, c.name);
		saveDhtCache(file, merged);
		assert.deepEqual(rowsOf(loadDhtCache(file, c.now)), c.merged, c.name);
	}
	for (const [name, hex] of v.badCaches) {
		assert.throws(() => decodeDhtCache(fromHex(hex)), name);
		writeFileSync(file, fromHex(hex));
		assert.deepEqual(loadDhtCache(file, 0), [], name);
	}
	saveDhtCache(file, []);
	assert.throws(() => readFileSync(file), { code: "ENOENT" }, "no contacts, no file");
	assert.deepEqual(loadDhtCache(file, 0), []);
});
