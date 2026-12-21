import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { call, duplex, sink, source } from "./api.ts";
import type { Value } from "./cbor.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import { closeRpc, createService, isCallError, sameValue, serveRpc, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type Case = {
	name: string;
	kind: "call" | "source" | "sink" | "duplex";
	describe: { [k: string]: Value };
	input?: Value[];
	items: Value[];
	result: Value;
	callee: { received: number; error: number | null; hook: string | null };
	caller: { received: number; error: string | null };
};
const { cases } = JSON.parse(readFileSync(new URL("../../spec/vectors/output.json", import.meta.url), "utf8")) as { cases: Case[] };
const KINDS = { call: KIND.call, source: KIND.output, sink: KIND.input, duplex: KIND.duplex };
const seed = (b: number) => new Uint8Array(32).fill(b);
type T = { after: (f: () => void) => void };

/** One method per case: `m0`, `m1`, …; the handler sends the items and returns the result. */
function methods(): ServiceMethod[] {
	return cases.map((cs, i) => {
		const base = { name: `m${i}`, id: 8 + i, kind: KINDS[cs.kind], describe: cs.describe };
		if (cs.kind === "call") return { ...base, handler: () => cs.result };
		return {
			...base,
			stream: async (_c, input, output) => {
				if (cs.kind === "sink") for await (const _ of input) void _;
				for (const x of cs.items) await output(x);
				return cs.result;
			},
		};
	});
}

async function connect(t: T, checkOutput: boolean, hook: Array<[string, unknown]>): Promise<RpcConn> {
	const service = createService(methods());
	const tcp = serveNode(service, {
		accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 },
		rpc: { checkOutput, onHandlerError: (m, e) => hook.push([m, e]) },
	});
	await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
	const remote = createIdentity(seed(2), "classic").peerId;
	const sc = await connectHello({ host: "127.0.0.1", port: (tcp.address() as AddressInfo).port }, { profile: "classic", appKey: "test", seed: seed(5), remote }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, undefined, {});
	t.after(() => {
		closeRpc(c);
		tcp.close();
	});
	return c;
}

/** Calls case `i` and returns how many items came and how it ended. */
async function run(c: RpcConn, i: number, validate: boolean): Promise<{ received: number; error: number | string | null; result?: Value }> {
	const cs = cases[i]!;
	const name = `m${i}`;
	let received = 0;
	try {
		let result: Value;
		if (cs.kind === "call") result = await call(c, name, [], { validate });
		else if (cs.kind === "sink") result = await sink(c, name, [], cs.input ?? [], { validate });
		else {
			const s = cs.kind === "source" ? source(c, name, [], { validate }) : duplex(c, name, [], { validate });
			for await (const _ of s) received++;
			result = await s.result;
		}
		return { received, error: null, result };
	} catch (e) {
		if (isCallError(e)) {
			assert.equal(e.callMessage, undefined, `${cs.name}: 500 without text`);
			return { received, error: e.callCode };
		}
		if (isAlligatorError(e, "schema")) return { received, error: e.message };
		throw e;
	}
}

test("output checks by the callee (9.3, vectors/output.json)", async (t) => {
	const hook: Array<[string, unknown]> = [];
	const c = await connect(t, true, hook);
	for (const [i, cs] of cases.entries()) {
		hook.length = 0;
		const got = await run(c, i, false);
		assert.deepEqual({ received: got.received, error: got.error }, { received: cs.callee.received, error: cs.callee.error }, cs.name);
		if (cs.callee.error === null) assert.ok(sameValue(got.result!, cs.result), cs.name);
		const h = hook.find(([m]) => m === `m${i}`);
		assert.equal(h && isAlligatorError(h[1], "schema") ? h[1].message : null, cs.callee.hook, `${cs.name}: hook`);
	}
});

test("output checks by the caller with validate (9.3, vectors/output.json)", async (t) => {
	const hook: Array<[string, unknown]> = [];
	const c = await connect(t, false, hook);
	for (const [i, cs] of cases.entries()) {
		const got = await run(c, i, true);
		assert.deepEqual({ received: got.received, error: got.error }, { received: cs.caller.received, error: cs.caller.error }, cs.name);
		if (cs.caller.error === null) assert.ok(sameValue(got.result!, cs.result), cs.name);
	}
	assert.deepEqual(hook, [], "the callee checks nothing");
	// without validate the caller takes everything as it comes
	const wrong = cases.findIndex((cs) => cs.name === "call: result of the wrong type");
	assert.equal((await run(c, wrong, false)).result, "five");
});
