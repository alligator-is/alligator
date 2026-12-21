import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createAddressBook, createAddressRecord, getAddressRecord, parseAddressRecord, putAddressRecord } from "./addrrecord.ts";
import { fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";

type Vectors = {
	valid: Array<{ name: string; seed: string; profile: Profile; now_ms: number; addrs: string[]; ttl: number; static_ek: boolean; peer_id: string; record: string }>;
	invalid: Array<{ name: string; record: string }>;
	parse_valid: Array<{ name: string; record: string }>;
	store: Array<{ name: string; capacity: number; steps: Array<{ op: "put" | "get"; record: string; peer_id: string; now_ms: number; result: string }> }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/address-record.json", import.meta.url), "utf8")) as Vectors;

test("address record: create and verify vectors", () => {
	for (const x of v.valid) {
		const id = createIdentity(fromHex(x.seed), x.profile);
		const addrs = x.addrs.map(parseMultiaddr);
		const rec = createAddressRecord(id, addrs, x.ttl, x.now_ms, x.static_ek);
		assert.equal(toHex(rec), x.record, x.name);
		const r = parseAddressRecord(rec);
		assert.equal(toHex(r.peerId), x.peer_id);
		assert.equal(r.seq, x.now_ms);
		assert.equal(r.ttl, x.ttl);
		assert.deepEqual(r.addrs.map(toHex), addrs.map(toHex));
		assert.equal(r.staticEk !== undefined, x.static_ek);
	}
	for (const x of v.parse_valid) assert.doesNotThrow(() => parseAddressRecord(fromHex(x.record)), x.name);
	for (const x of v.invalid) assert.throws(() => parseAddressRecord(fromHex(x.record)), (e) => isAlligatorError(e, "address-record"), x.name);
});

test("address record: store (highest seq, time, full)", () => {
	for (const c of v.store) {
		const b = createAddressBook(c.capacity);
		c.steps.forEach((s, i) => {
			if (s.op === "put") assert.equal(putAddressRecord(b, fromHex(s.record), s.now_ms).result, s.result, `${c.name}, step ${i}`);
			else assert.equal(toHex(getAddressRecord(b, fromHex(s.peer_id), s.now_ms)?.rec ?? new Uint8Array()), s.record, `${c.name}, step ${i}`);
		});
	}
});
