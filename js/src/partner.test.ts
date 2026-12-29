/** Mandates in a node (SPEC 8.13, PLANUNG DK20 to DK41): the vectors, and over a connection. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Access, createAccess, createTokenStore, storeGet, storePut, tokenRefsOf } from "./access.ts";
import { auditEntries, createAuditLog } from "./audit.ts";
import { addRoot, addToken, authorize, createAuthorizer, peerGroups, removeRoot, revokeBy, rootPqKeyOf, setRootPqKey, setRootScope, tokenAdmits, type TokenBundle } from "./authorizer.ts";
import { checkedBundle, partnerRoots } from "./authorizer-partner.ts";
import { fromHex, toHex } from "./bytes.ts";
import { decodeValue, encodeValue } from "./cbor.ts";
import { parseAccess, type RootScope } from "./config.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import { readMandate, signMandate } from "./mandate.ts";
import { addRevocation, createRevocationStore, MAX_PARTNER_REVOCATIONS, revokedIds, setPartnerRoots, type RevocationStore } from "./revocations.ts";
import { createRoot, inspectToken, issueToken, signRevocation } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, openStreamName, type RpcConn, serveRpc, streamRecv } from "./rpc.ts";
import { bundleFromValue, bundleValue, parseTokenText, tokenRef, tokenText } from "./token.ts";
import { connectHello } from "./transport.ts";

type Step = {
	present?: { peer: string; token: string };
	call?: { peer: string; method: string };
	groups?: string;
	admits?: string;
	partners?: string[];
	revoke?: { root: string; ids: string[] };
	scope?: { root: string; scope: RootScope | null };
	addRoot?: string;
	removeRoot?: string;
	pqKeys?: Record<string, boolean>;
	kept?: { peer: string; token: string };
	roots?: string[];
	at: number;
	expect: unknown;
};
type V = {
	node: string;
	peers: Record<string, string>;
	access: string;
	limits: Record<string, number>;
	roots: Record<string, string>;
	ids: Record<string, string>;
	tokens: Record<string, string>;
	forms: { name: string; value: string; ok: boolean }[];
	scenarios: { name: string; profile: Profile; hybrid?: true; roots: string[]; keys?: Record<string, string>; steps: Step[] }[];
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/partner.json", import.meta.url), "utf8")) as V;

test("partner: a token brings its mandates along, also as text", () => {
	for (const f of v.forms) {
		const b = bundleFromValue(decodeValue(fromHex(f.value)));
		assert.equal(b !== undefined, f.ok, f.name);
		if (!b) continue;
		assert.equal(toHex(encodeValue(bundleValue(b))), f.value, f.name);
		assert.deepEqual(parseTokenText(tokenText(b)), b, f.name);
		const bare = parseTokenText(tokenText(b, { withKey: false }));
		assert.equal(bare.mandates?.length, b.mandates?.length);
		assert.ok(!bare.rootPqKey && bare.mandates?.every((m) => !m.issuerPqKey) !== false, f.name);
	}
});

for (const sc of v.scenarios) {
	test(`partner: ${sc.name}`, async () => {
		const x = sc.profile === "pq" || sc.hybrid ? "pq " : "";
		const root = (n: string) => fromHex(v.roots[x + n]!);
		const peer = (n: string) => fromHex(v.peers[n]!);
		const az = await createAuthorizer({ profile: sc.profile, node: fromHex(v.node), roots: sc.roots.map(root), access: parseAccess(v.access), limits: v.limits });
		for (const [n, k] of Object.entries(sc.keys ?? {})) assert.ok(setRootPqKey(az, root(n), fromHex(k)));
		for (const [i, s] of sc.steps.entries()) {
			const [where, now] = [`step ${i + 1}: ${JSON.stringify(s)}`, new Date((s.at ?? 0) * 1000)];
			if (s.present) assert.equal(addToken(az, peer(s.present.peer), bundleFromValue(decodeValue(fromHex(v.tokens[x + s.present.token]!)))!, s.at * 1000), s.expect, where);
			else if (s.call) assert.equal(authorize(az, { peer: peer(s.call.peer), method: s.call.method, kind: 0, now }).allow, s.expect, where);
			else if (s.groups) assert.deepEqual(peerGroups(az, peer(s.groups), now, s.roots?.map(root)).groups, s.expect, where);
			else if (s.admits) assert.equal(tokenAdmits(az, peer(s.admits), s.at * 1000), s.expect, where);
			else if (s.partners) assert.deepEqual(partnerRoots(az, s.at * 1000).map((r) => toHex(r.rootId)), s.partners.map((n) => toHex(root(n))), where);
			else if (s.revoke) revokeBy(az, s.revoke.ids.map((n) => ({ rootId: root(s.revoke!.root), revocationId: fromHex(v.ids[x + n]!) })));
			else if (s.scope) assert.ok(setRootScope(az, root(s.scope.root), s.scope.scope), where);
			else if (s.pqKeys) for (const [n, known] of Object.entries(s.pqKeys)) assert.equal(rootPqKeyOf(az, root(n)) !== undefined, known, where);
			else if (s.kept) assert.equal(toHex(encodeValue(bundleValue(checkedBundle(az, peer(s.kept.peer), bundleFromValue(decodeValue(fromHex(v.tokens[x + s.kept.token]!)))!)))), s.expect, where);
			else if (s.addRoot) assert.ok(addRoot(az, root(s.addRoot)), where);
			else if (s.removeRoot) removeRoot(az, root(s.removeRoot));
			else assert.fail(where);
		}
	});
}

// Over a connection

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const id = (b: number) => createIdentity(seed(b), "classic").peerId;
const own = createRoot(seed(7), "classic");
const partner = createRoot(seed(8), "classic");
const nowS = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eventually = async (what: string, f: () => boolean) => {
	for (const t0 = Date.now(); !f(); await sleep(20)) assert.ok(Date.now() - t0 < 5000, what);
};
const forbidden = (e: unknown) => isCallError(e) && e.callCode === CODE.forbidden;
const service = createService([
	{ name: "shop.echo", id: 8, handler: (c) => c.args[0] ?? null },
	{ name: "base.echo", id: 9, handler: (c) => c.args[0] ?? null },
	{
		name: "shop.watch",
		id: 10,
		kind: KIND.output,
		stream: async (_c, _in, out, signal) => {
			await out("on");
			await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
			return null;
		},
	},
]);

/** A node that trusts only `own`; `dir` keeps its tokens and revocations. */
async function node(t: T, dir: string) {
	const az = await createAuthorizer({ profile: "classic", node: id(2), roots: [own.rootId] });
	const store = createRevocationStore([{ rootId: own.rootId }], { dir: join(dir, "revocations"), pollMs: 200 });
	const a = createAccess(az, { store: createTokenStore(join(dir, "tokens")), admissionMs: 2000, lookMs: 20, askMs: 3_600_000 });
	const [audit, conns] = [createAuditLog(), [] as RpcConn[]];
	const srv = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, rpc: { access: a, revocations: store, audit }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const stop = () => {
		for (const c of conns) closeRpc(c);
		srv.close();
	};
	t.after(stop);
	const { port } = srv.address() as AddressInfo;
	const dial = async (peer: number, tokens: TokenBundle[], revocations?: RevocationStore) => {
		const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(peer), remote: id(2) }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
		const c = serveRpc(sc, service, { tokens, ...(revocations ? { revocations } : {}) });
		t.after(() => closeRpc(c));
		return c;
	};
	const denied = () => auditEntries(audit).filter((e) => e.kind === "token").map((e) => e.detail);
	return { a: a as Access, store, dial, stop, denied };
}

const mandate = (from = nowS(), until = nowS() + 90 * DAY) => signMandate(own, { partner: partner.rootId, scope: { prefixes: ["shop."], groups: [], maxDays: 30 }, from, until });
const token = async (peer: number, mandates?: Uint8Array[]): Promise<TokenBundle> => {
	const t = await issueToken(partner, { holder: id(peer), prefixes: [""], expires: new Date((nowS() + 20 * DAY) * 1000) });
	return { ...t, ...(mandates ? { mandates: mandates.map((m) => ({ mandate: m })) } : {}) };
};
const revocation = async (b: TokenBundle, seq: number) => signRevocation(partner, seq, (await inspectToken(b.token, partner.rootId)).blocks[0]!.revocationId, nowS() + 30 * DAY);

test("partner: with its mandate a token counts at a node that knows only the own root, until that is revoked", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-partner-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const n = await node(t, dir);
	const m = mandate();
	const [ann, ben] = [await token(1, [m]), await token(3, [m])];

	const c = await n.dial(1, [ann]);
	assert.equal(await invokeName(c, "shop.echo", ["a"]), "a");
	await assert.rejects(invokeName(c, "base.echo", ["a"]), forbidden);
	const watch = await openStreamName(c, "shop.watch");
	assert.deepEqual(await streamRecv(watch), { done: false, value: "on" });

	// the partner withdraws a token of its own: its node has the list, and this one asks for it
	const list = createRevocationStore([{ rootId: partner.rootId }], { pollMs: 3_600_000 });
	assert.equal(addRevocation(list, await revocation(ben, 1)).result, "ok");
	const b = await n.dial(3, [ben], list);
	await eventually("the node knows the list of the partner", () => revokedIds(n.store).length === 1);
	await assert.rejects(invokeName(b, "shop.echo", ["b"]));
	assert.equal(await invokeName(c, "shop.echo", ["c"]), "c", "nobody else is concerned");

	// after a restart: token and mandate come out of the store, and so does what the partner has revoked
	n.stop();
	const again = await node(t, dir);
	assert.equal(revokedIds(again.store).length, 0, "without a mandate nothing of the partner is known");
	const d = await again.dial(1, [ann]);
	assert.equal(await invokeName(d, "shop.echo", ["d"]), "d");
	assert.equal(revokedIds(again.store).length, 1);
	const e = await again.dial(3, [ben]);
	await assert.rejects(invokeName(e, "shop.echo", ["e"]));
	assert.deepEqual(again.denied(), ["revoked"]);

	// the own root ends the mandate: a running stream too
	const run = await openStreamName(d, "shop.watch");
	assert.deepEqual(await streamRecv(run), { done: false, value: "on" });
	const entry = signRevocation(own, 1, readMandate(m)!.id, nowS() + 90 * DAY);
	const res = addRevocation(again.store, entry);
	assert.equal(res.result, "ok");
	revokeBy(again.a.authorizer, [res.revocation!]);
	await assert.rejects(streamRecv(run), forbidden);
	await eventually("nobody has the token any more", () => !tokenAdmits(again.a.authorizer, id(1)));
});

// The peer may have a newer one (DK26).
test("partner: a stored token whose mandate is over is fetched once more", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-partner-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const n = await node(t, dir);
	const old = await token(1, [mandate(nowS() - DAY, nowS() - 1)]);
	storePut(n.a.store, old);
	const fresh = { ...old, mandates: [{ mandate: mandate() }] };
	const c = await n.dial(1, [fresh]);
	assert.equal(await invokeName(c, "shop.echo", ["a"]), "a");
	assert.deepEqual(storeGet(n.a.store, tokenRef(old.token))?.mandates?.map((m) => toHex(m.mandate)), [toHex(fresh.mandates[0]!.mandate)]);
});

test("partner: its list is kept as long as it has a mandate", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-partner-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const s = createRevocationStore([{ rootId: own.rootId }], { dir });
	assert.deepEqual(setPartnerRoots(s, [{ rootId: partner.rootId }]), { added: [], gone: [] });
	assert.equal(addRevocation(s, await revocation(await token(1), 1)).result, "ok");
	assert.deepEqual(setPartnerRoots(s, [{ rootId: partner.rootId }]), { added: [], gone: [] });
	const { gone } = setPartnerRoots(s, []);
	assert.equal(gone.length, 1);
	assert.equal(s.roots.size, 1, "the own root stays");
	assert.ok(existsSync(join(dir, toHex(partner.rootId))), "the file stays (11.4)");
	assert.equal(setPartnerRoots(s, [{ rootId: partner.rootId }]).added.length, 1);
});

test("partner: its list does not grow without end", () => {
	const s = createRevocationStore([{ rootId: own.rootId }]);
	setPartnerRoots(s, [{ rootId: partner.rootId }]);
	const list = s.roots.get(toHex(partner.rootId))!;
	const entry = (seq: number) => signRevocation(partner, seq, new Uint8Array(64).fill(seq), nowS() + DAY);
	assert.equal(addRevocation(s, entry(1)).result, "ok");
	const one = list.entries.get(1)!;
	for (let q = 2; q <= MAX_PARTNER_REVOCATIONS; q++) list.entries.set(-q, one); // as if they were there
	assert.equal(addRevocation(s, entry(2)).result, "full");
	assert.equal(addRevocation(s, entry(1)).result, "known");
	assert.deepEqual([list.maxSeq, list.gapless], [1, 1], "asked for again later");
	list.entries.delete(-2);
	assert.equal(addRevocation(s, entry(2)).result, "ok");
});
