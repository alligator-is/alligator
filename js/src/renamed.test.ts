// Methods under an old and a new name (SPEC 7.3).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { createIdentity } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { namedCall } from "./named-call.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createService, describe, isCallError, renamedFrom, sameValue, type ServiceMethod } from "./rpc.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { nodeConns, runNode, type RunningNode } from "./run.ts";
import { ticketText } from "./ticket.ts";

type Description = { [key: string]: Value };
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/schema.json", import.meta.url), "utf8")) as {
	services: Array<{ name: string; methods: Array<[string, Description]>; fault: string | null }>;
	renamed: Array<{ name: string; describe: Description; old: Description }>;
};

test("vectors: replacedBy names another method of the service", () => {
	for (const s of v.services) {
		const create = () => createService(s.methods.map(([name, d], i) => ({ name, id: 8 + i, describe: d, handler: () => null })));
		if (s.fault === null) create();
		else assert.throws(create, (e) => (e as Error).message.endsWith(s.fault!), s.name);
	}
});

test("vectors: the description of the old name", () => {
	for (const r of v.renamed) {
		const now: ServiceMethod = { name: "shop.order.v2", id: 9, describe: r.describe, handler: () => null };
		const before = structuredClone(r.describe);
		const old = renamedFrom(now, "shop.order", 8);
		assert.deepEqual([old.name, old.id, old.handler], ["shop.order", 8, now.handler]);
		assert.ok(sameValue(old.describe!, r.old), r.name);
		assert.deepEqual(now.describe, before, "the new one stays as it is");
	}
});

const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");

test("both names work, each with its own right", { timeout: 60_000 }, async (t) => {
	const node = async (own: number, rights: string[], methods: ServiceMethod[], peers = {}): Promise<RunningNode> => {
		const dir = mkdtempSync(join(tmpdir(), "alligator-renamed-"));
		const file = join(dir, "node.json");
		writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
		const holder = createIdentity(seed(own), "classic").peerId;
		saveHeld(heldDir(file), (await issueToken(root, { holder, rights, expires: new Date(Date.now() + 86_400_000) })) as TokenBundle);
		writeFileSync(file, JSON.stringify({ v: 1, seed: "node.seed", appKey: "renamed", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], roots: [rootIdText(root.rootId)], local: false, mdns: false, connect: { pkarr: false, lookup: false }, peers }));
		const n = await runNode(file, { methods });
		t.after(async () => {
			await n.close();
			rmSync(dir, { recursive: true, force: true });
		});
		return n;
	};
	const order: ServiceMethod = { name: "shop.order.v2", id: 9, describe: { desc: "orders" }, handler: (c) => c.method };
	const shop = await node(1, ["none"], [order, renamedFrom(order, "shop.order", 8)]);
	const at = ticketText({ peerId: shop.peerId, addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${shop.addresses[0]!.split(":")[1]}`)] });
	const forbidden = (e: unknown) => isCallError(e, 403);
	const early = await node(2, ["shop.order"], [], { shop: at });
	assert.equal(await namedCall(early, "shop", "shop.order"), "shop.order");
	await assert.rejects(namedCall(early, "shop", "shop.order.v2"), forbidden, "the right for the old name is none for the new one");
	const late = await node(3, ["shop.order.v2"], [], { shop: at });
	assert.equal(await namedCall(late, "shop", "shop.order.v2"), "shop.order.v2");
	await assert.rejects(namedCall(late, "shop", "shop.order"), forbidden);
	const d = (await describe(nodeConns(early, shop.peerId)[0]!)) as { [name: string]: Value };
	assert.ok(sameValue([d["shop.order"]!, d["shop.order.v2"]!], [{ desc: "orders", replacedBy: "shop.order.v2" }, { desc: "orders" }]));
});
