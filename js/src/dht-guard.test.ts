import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createDhtGuard, DHT_MAX_NONCES, DHT_NONCES_PER_NET, DHT_PINGS_PER_S, DHT_REQUESTS_PER_IP, DHT_STORES_PER_IP, DHT_TIME_WINDOW_S, dhtAdmit, dhtAdmitPing, dhtAdmitStore } from "./dht-guard.ts";
import { dhtNet } from "./dht-store.ts";
import { ipKey } from "./limits.ts";
import { ipBytes } from "./mdns.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/dht-guard.json", import.meta.url), "utf8"));

test("vectors: limits", () => {
	assert.deepEqual(v.limits, { timeWindowS: DHT_TIME_WINDOW_S, requestsPerIp: DHT_REQUESTS_PER_IP, storesPerIp: DHT_STORES_PER_IP, nonces: DHT_MAX_NONCES, noncesPerNet: DHT_NONCES_PER_NET, pings: DHT_PINGS_PER_S });
});

test("vectors: time window, repetition, limits per IP and for ping", () => {
	for (const c of v.cases) {
		const { what, ...limits } = c.case;
		const g = createDhtGuard(limits);
		c.steps.forEach((s: any, i: number) => {
			const at = `${what}, step ${i}`;
			if (s.event === "store") assert.equal(dhtAdmitStore(g, ipKey(s.ip), s.clock), s.want, at);
			else if (s.event === "ping") assert.equal(dhtAdmitPing(g, s.clock), s.want, at);
			else {
				assert.equal(dhtAdmit(g, ipKey(s.ip), dhtNet(ipBytes(s.ip)!), s.nonce, s.t, s.now, s.clock), s.want, at);
				assert.equal(g.remembered, s.remembered, at);
			}
		});
	}
});
