import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import {
	createDhtStore,
	DHT_MAX_CLOSER,
	DHT_MAX_EXP_AHEAD_MS,
	DHT_MAX_SEQ_AHEAD_MS,
	DHT_MAX_STORED,
	DHT_MAX_STORED_PER_IP,
	dhtStoreGet,
	dhtStorePut,
	dhtStoreSweep,
	type DhtStore,
} from "./dht-store.ts";
import {
	createDhtTable,
	DHT_BUCKET_SIZE,
	DHT_MAX_FAILS,
	DHT_PER_SUBNET,
	DHT_REPLACEMENTS,
	dhtAnswered,
	dhtCandidate,
	dhtCloserCount,
	dhtFailed,
	dhtNearest,
	dhtRemove,
	type DhtNode,
	type DhtTable,
	type DhtTableContact,
} from "./dht-table.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/dht-table.json", import.meta.url), "utf8"));

type NodeJson = [string, string, number, number | null];

const nodeOf = ([id, ip, port, tcpPort]: NodeJson): DhtNode => ({ id: fromHex(id), peerId: fromHex(id), ip: fromHex(ip), port, tcpPort });
const nodeJson = (n: DhtNode | undefined) => (n ? [toHex(n.id), toHex(n.ip), n.port, n.tcpPort] : null);
const contactJson = (c: DhtTableContact) => [...nodeJson(c.node)!, c.lastSeen, c.fails, c.moved ? nodeJson(c.moved)!.slice(1) : null];

function tableJson(t: DhtTable): unknown {
	return t.buckets.flatMap((b, i) => (b.contacts.length + b.replacements.length > 0 ? [[i, b.contacts.map(contactJson), b.replacements.map(contactJson)]] : []));
}

const byKey = (a: [string, unknown], b: [string, unknown]) => (a[0] < b[0] ? -1 : 1);

function storeJson(s: DhtStore): unknown {
	const entries = [...s.entries].sort(byKey).map(([target, e]) => [target, e.seq, e.exp, toHex(e.entry)]);
	return { entries, sources: [...s.sources].sort(byKey) };
}

function runStep(t: DhtTable, s: DhtStore, st: any): Record<string, unknown> {
	switch (st.event) {
		case "candidate":
			return { ping: nodeJson(dhtCandidate(t, nodeOf(st.node))) };
		case "pong":
			return { ping: nodeJson(dhtAnswered(t, nodeOf(st.node), st.now)) };
		case "fail":
			return { ping: nodeJson(dhtFailed(t, nodeOf(st.node))) };
		case "remove":
			return { ping: nodeJson(dhtRemove(t, fromHex(st.id))) };
		case "nearest": {
			const target = fromHex(st.target);
			return { nearest: dhtNearest(t, target, st.n).map((n) => toHex(n.id)), closer: dhtCloserCount(t, target) };
		}
		case "store": {
			const target = fromHex(st.target);
			let checks = 0;
			const valid = () => {
				checks++;
				return st.valid;
			};
			const put = { target, seq: st.seq, exp: st.exp, entry: fromHex(st.entry), ip: fromHex(st.ip), closer: dhtCloserCount(t, target) };
			const result = dhtStorePut(s, put, valid, st.now);
			assert.ok(checks <= 1);
			return { result, checked: checks === 1 };
		}
		case "read": {
			const e = dhtStoreGet(s, fromHex(st.target), st.now);
			return { entry: e ? toHex(e) : null };
		}
		case "sweep":
			return { dropped: dhtStoreSweep(s, st.now) };
		default:
			throw new Error(`unknown event ${st.event}`);
	}
}

test("limits of table and store as in vectors/dht-table.json", () => {
	assert.deepEqual(v.limits, {
		bucketSize: DHT_BUCKET_SIZE,
		replacements: DHT_REPLACEMENTS,
		maxFails: DHT_MAX_FAILS,
		perSubnet: DHT_PER_SUBNET,
		maxStored: DHT_MAX_STORED,
		maxStoredPerIp: DHT_MAX_STORED_PER_IP,
		maxCloser: DHT_MAX_CLOSER,
		maxSeqAheadMs: DHT_MAX_SEQ_AHEAD_MS,
		maxExpAheadMs: DHT_MAX_EXP_AHEAD_MS,
	});
	const s = createDhtStore();
	assert.deepEqual([s.max, s.perIp], [DHT_MAX_STORED, DHT_MAX_STORED_PER_IP]);
});

test("routing table and store against vectors/dht-table.json", () => {
	assert.ok(v.cases.length > 0);
	for (const { case: c, steps } of v.cases) {
		const t = createDhtTable(fromHex(c.self), c);
		const s = createDhtStore(c.maxStored, c.maxStoredPerIp);
		steps.forEach((st: any, i: number) => {
			const got = runStep(t, s, st);
			if (st.table) got.table = tableJson(t);
			if (st.store) got.store = storeJson(s);
			const want = Object.fromEntries(Object.keys(got).map((k) => [k, st[k]]));
			assert.deepEqual(got, want, `${c.name}, step ${i + 1} (${st.event})`);
		});
	}
});

test("the table keeps its own copy of what it is given", () => {
	const t = createDhtTable(new Uint8Array(2), { perSubnet: DHT_PER_SUBNET, lan: false, loopback: false });
	const node = nodeOf(["8001", "c0000201", 4001, null]);
	dhtAnswered(t, node, 1);
	node.id.fill(0);
	node.ip.fill(0);
	assert.deepEqual(nodeJson(dhtNearest(t, fromHex("8001"), 1)[0]), ["8001", "c0000201", 4001, null]);
});
