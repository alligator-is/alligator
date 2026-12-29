/** What a partner or a stranger can cost a node, and what a token bound to a mandate says (SPEC 8.13, PLANUNG DK33 to DK41). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, createTokenStore, storeGet, tokenRefsOf } from "./access.ts";
import { auditEntries, createAuditLog } from "./audit.ts";
import { addToken, createAuthorizer, type TokenBundle } from "./authorizer.ts";
import { tokenMandateFrom } from "./biscuit.ts";
import { fromHex, toHex } from "./bytes.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { partnerRevocationId, signMandate } from "./mandate.ts";
import { addRevocation, createRevocationStore, MAX_PARTNER_REVOCATIONS, setPartnerRoots } from "./revocations.ts";
import { createRoot, grantCode, inspectToken, issueToken, type Root, signRevocation } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, type RpcConn, serveRpc } from "./rpc.ts";
import { MAX_REJECTED_TOKENS, presentTokens } from "./rpc-access.ts";
import { tokenRef } from "./token.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const id = (b: number) => createIdentity(seed(b), "classic").peerId;
const own = createRoot(seed(7), "classic");
const partner = createRoot(seed(8), "classic");
const stranger = createRoot(seed(66), "classic");
const DAY = 86_400;
const nowS = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eventually = async (what: string, f: () => boolean) => {
	for (const t0 = Date.now(); !f(); await sleep(10)) assert.ok(Date.now() - t0 < 5000, what);
};
const mandate = (to: Root = partner, n = 0) => signMandate(own, { partner: to.rootId, scope: { prefixes: ["shop."], groups: [], maxDays: 30 }, from: nowS() - 60, until: nowS() + (90 + n) * DAY });
const token = async (by: Root, right = "", mandates: Uint8Array[] = []): Promise<TokenBundle> => {
	const t = await issueToken(by, { holder: id(1), prefixes: [right], expires: new Date((nowS() + 20 * DAY) * 1000) });
	return { ...t, ...(mandates.length ? { mandates: mandates.map((m) => ({ mandate: m })) } : {}) };
};
/** Each time another one; it names a root the node trusts, but that has not signed it. */
const forged = (to: Root) => {
	const m = mandate(to);
	m[m.length - 1]! ^= 1;
	return m;
};

test("partner: a token is bound to the mandates of issuers", async () => {
	const g = { holder: id(1), rights: ["shop.buy"] };
	assert.match(grantCode({ ...g, mandateFrom: [own.rootId, partner.rootId] }), new RegExp(`^check if mandate\\(hex:${toHex(own.rootId)}\\) or mandate\\(hex:${toHex(partner.rootId)}\\);$`, "m"));
	assert.equal(grantCode({ ...g, mandateFrom: [] }), grantCode(g));
	assert.throws(() => grantCode({ ...g, mandateFrom: [own.rootId.subarray(1)] }));
	const bound = await issueToken(partner, { ...g, mandateFrom: [own.rootId] });
	assert.deepEqual(tokenMandateFrom(bound.token)?.map(toHex), [toHex(own.rootId)]);
	assert.equal(tokenMandateFrom((await issueToken(partner, g)).token), undefined);
	assert.match((await inspectToken(bound.token, partner.rootId)).blocks[0]!.code, /check if mandate\(/);
});

test("partner: the ID that ends everything, as in the vectors", () => {
	const v = JSON.parse(readFileSync(new URL("../../spec/vectors/partner.json", import.meta.url), "utf8")) as { roots: Record<string, string>; ids: Record<string, string> };
	for (const x of ["", "pq "]) assert.equal(toHex(partnerRevocationId(fromHex(v.roots[`${x}partner`]!))), v.ids[`${x}everything of partner`]);
});

test("partner: a token of an unknown root is tried once with each partner, not with each mandate", async () => {
	const az = await createAuthorizer({ profile: "classic", node: id(2), roots: [own.rootId] });
	assert.equal(addToken(az, id(1), await token(partner, "", [0, 1, 2, 3].map((n) => mandate(partner, n)))), "ok");
	assert.equal(az.mandates.length, 4);
	let opened = 0;
	const { Biscuit } = az.b;
	az.b = { ...az.b, Biscuit: { fromBytes: (t: Uint8Array, k: unknown) => (opened++, Biscuit.fromBytes(t, k)) } };
	assert.equal(addToken(az, id(1), await token(stranger)), "root");
	assert.equal(opened, 2, "the own root and the partner");
});

test("partner: what a node remembers of its list has an end, and the end costs no signature", () => {
	const s = createRevocationStore([{ rootId: own.rootId }]);
	setPartnerRoots(s, [{ rootId: partner.rootId }]);
	const list = s.roots.get(toHex(partner.rootId))!;
	const entry = (seq: number, until: number) => signRevocation(partner, seq, new Uint8Array(64).fill(seq), until);
	const good = entry(1, nowS() + DAY);
	assert.equal(addRevocation(s, good).result, "ok");
	assert.equal(addRevocation(s, entry(3, nowS() - 10)).result, "expired");
	for (let q = 4; list.entries.size + list.seen.size < MAX_PARTNER_REVOCATIONS; q++) list.seen.add(q); // as if they had come
	const broken = entry(20_000, nowS() - 10);
	broken[broken.length - 1]! ^= 1;
	assert.equal(addRevocation(s, broken).result, "full", "its signature is not looked at");
	assert.equal(addRevocation(s, good).result, "known");
	assert.equal(list.entries.size + list.seen.size, MAX_PARTNER_REVOCATIONS);
	list.seen.delete(4);
	assert.equal(addRevocation(s, broken).result, "invalid");
	assert.equal(addRevocation(s, entry(20_000, nowS() - 10)).result, "expired");
});

const service = createService([{ name: "shop.echo", id: 8, handler: (c) => c.args[0] ?? null }]);

/** A node in closed mode that trusts only `own`. */
async function node(t: T) {
	const az = await createAuthorizer({ profile: "classic", node: id(2), roots: [own.rootId] });
	const store = createRevocationStore([{ rootId: own.rootId }]);
	const a = createAccess(az, { store: createTokenStore(), admissionMs: 5000 });
	const [audit, conns] = [createAuditLog(), [] as RpcConn[]];
	const srv = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, rpc: { access: a, revocations: store, audit }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		srv.close();
	});
	const { port } = srv.address() as AddressInfo;
	const dial = async (tokens: TokenBundle[]) => {
		const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(1), remote: id(2) }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
		const c = serveRpc(sc, service, { tokens });
		t.after(() => closeRpc(c));
		return c;
	};
	const denied = () => auditEntries(audit).filter((e) => e.kind === "token" && e.detail === "mandate").length;
	return { a, store, dial, denied, conns };
}

test("partner: a stranger cannot let a node check tokens without end", async (t) => {
	const n = await node(t);
	const c = await n.dial([]);
	const bad = await Promise.all(Array.from({ length: 24 }, (_, i) => token(stranger, `x${i}.`, [forged(stranger)])));
	const good = await token(partner, "", [mandate()]);
	await presentTokens(c, bad.slice(0, 8));
	await presentTokens(c, bad.slice(8, 16));
	assert.equal(n.denied(), MAX_REJECTED_TOKENS);
	await assert.rejects(presentTokens(c, bad.slice(16)), (e) => isCallError(e) && e.callCode === CODE.tooMany);
	await assert.rejects(presentTokens(c, [good]), (e) => isCallError(e) && e.callCode === CODE.tooMany);
	assert.equal(n.denied(), MAX_REJECTED_TOKENS);
	assert.equal(n.conns[0]!.admitted, false);
	// on another connection it counts, and who is admitted may show more
	const d = await n.dial([good]);
	assert.equal(await invokeName(d, "shop.echo", ["a"]), "a");
	for (let i = 0; i < 24; i += 8) await presentTokens(d, bad.slice(i, i + 8));
	assert.equal(await invokeName(d, "shop.echo", ["b"]), "b");
});

test("partner: a node asks a stranger for no revocations, and one it admits at once", async (t) => {
	const n = await node(t);
	const root = n.store.roots.get(toHex(own.rootId))!;
	const c = await n.dial([]);
	await presentTokens(c, [await token(stranger)]);
	await sleep(100);
	assert.equal(root.asked.size, 0);
	await presentTokens(c, [await token(partner, "", [mandate()])]);
	await eventually("both are asked for", () => root.asked.size > 0 && (n.store.roots.get(toHex(partner.rootId))?.asked.size ?? 0) > 0);
});

test("partner: a node stores of a bundle only what it has checked", async (t) => {
	const n = await node(t);
	const good = mandate();
	const b = await token(partner, "", [good, forged(partner), new Uint8Array(16 * 1024), good]);
	const c = await n.dial([b]);
	assert.equal(await invokeName(c, "shop.echo", ["a"]), "a");
	assert.deepEqual(storeGet(n.a.store, tokenRef(b.token))?.mandates, [{ mandate: good }]);
});
