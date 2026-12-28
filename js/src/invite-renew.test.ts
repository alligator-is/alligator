/**
 * Renewing tokens of invitations (PLANUNG step 4c.6, EL17, IR1–IR7): `node.invite.renew` at
 * A only in the last third, the same groups, both tokens in the record, revocation of both;
 * a foreign token gets `403`; B renews by itself with `held/<ref>.from`.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { fromHex, toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { createInvite, inviteRecordId, loadInviteRecords, saveInviteRecord } from "./invites.ts";
import { LOCAL_PIPE_PREFIX } from "./local.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, loadHeld, loadHeldFrom } from "./node.ts";
import { closeRpc, CODE, createService, invoke, invokeName, isCallError, type RpcConn, serveRpc, type ServiceMethod } from "./rpc.ts";
import { createRoot, inspectToken, issueToken, rootIdText, tokenExpiry } from "./roots.ts";
import { renewInvites, runNode } from "./run.ts";
import { connectHello } from "./transport.ts";
import { tokenRef } from "./authorizer.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const fail = (e: unknown) => (isCallError(e) ? (e.callMessage ? `${e.callCode} ${e.callMessage}` : `${e.callCode}`) : String(e));
const outcome = (p: Promise<unknown>) =>
	p.then(
		() => "ok",
		(e) => fail(e),
	);
const methods: ServiceMethod[] = [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }];
const RENEW = 66;

function nodeDir(t: T, b: number, profile: Profile, json: Record<string, unknown> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-renew-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), toHex(seed(b)) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "echo");\n');
	const cfg = { v: 1, seed: "node.seed", appKey: "test", profile, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, access: "access.datalog", limits: { datalogTimeMs: 1000 }, ...json };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	return dir;
}

for (const profile of ["classic", "pq"] as const) {
	test(`${profile}: renew only in the last third, same groups, B by itself, revocation hits both (EL17)`, async (t) => {
		const other = createRoot(seed(7), profile);
		const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}renew-${randomBytes(6).toString("hex")}` : undefined;
		const aDir = nodeDir(t, 1, profile, { invite: { groups: ["visitors"] }, roots: [rootIdText(other.rootId)], local: local ?? "node.sock" });
		const bDir = nodeDir(t, 2, profile);
		const a = await runNode(join(aDir, "node.json"), { methods });
		t.after(() => void a.close());
		const b = await runNode(join(bDir, "node.json"));
		t.after(() => void b.close());
		const port = a.addresses[0]!.split(":").at(-1);
		const ma = parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`);
		const { text } = createInvite(aDir, { groups: ["visitors"], confirm: false }, a.peerId, "test", [ma], { groups: ["visitors"], validS: 3600 }, Math.floor(Date.now() / 1000));
		const acc = await b.acceptInvite(text);
		const oldRef = toHex(acc.ref);
		assert.match(readFileSync(join(bDir, "held", `${oldRef}.from`), "utf8"), /^\S+ \d+\nkey\nguest\nsettled\n$/, "it came into the network through a, as a guest (2.6)");

		// fresh: not due, also with the ref; a wrong argument
		assert.equal(await outcome(invoke(acc.conn, RENEW, [])), `${CODE.forbidden} not due`);
		assert.equal(await outcome(invoke(acc.conn, RENEW, [acc.ref])), `${CODE.forbidden} not due`);
		assert.equal(await outcome(invoke(acc.conn, RENEW, [new Uint8Array(3)])), `${CODE.badRequest} [? token-ref]`);
		assert.equal(await renewInvites(b), 0, "B: not due yet");

		// A's clock 45 minutes on: 15 minutes left of 60, B's clock as well
		const later = Date.now() + 2_700_000;
		const r = loadInviteRecords(aDir)[0]!;
		r.redeemed[0]!.until = Math.floor(Date.now() / 1000) + 900;
		saveInviteRecord(aDir, r);
		assert.equal(await renewInvites(b, later), 1);
		const held = loadHeld(join(bDir, "held"));
		assert.equal(held.length, 1);
		const newRef = toHex(tokenRef(held[0]!.token));
		assert.notEqual(newRef, oldRef);
		assert.ok(!existsSync(join(bDir, "held", oldRef)) && !existsSync(join(bDir, "held", `${oldRef}.root`)) && !existsSync(join(bDir, "held", `${oldRef}.from`)), "the old token left held/");
		assert.ok(existsSync(join(bDir, "held", `${newRef}.root`)) && /\nkey\nguest\nsettled\n$/.test(readFileSync(join(bDir, "held", `${newRef}.from`), "utf8")), "and still says through whom it came");
		const info = await inspectToken(held[0]!.token, acc.rootId);
		assert.match(info.blocks[0]!.code, /group\("visitors"\)/);
		assert.ok(tokenExpiry(info)!.getTime() > Date.now() + 3_500_000, "a new expiry");
		const rec = loadInviteRecords(aDir)[0]!;
		assert.equal(rec.redeemed[0]!.tokens.length, 2, "old and new in the record");
		// B again at once: A says not due, and no second attempt within the hour
		assert.equal(await renewInvites(b, later), 0);

		// with the new token over a new connection: echo works
		const conn = await b.dial(a.peerId, [ma]);
		assert.equal(await invokeName(conn, "echo", ["hi"]), "hi");

		// a foreign token (another root, admitted): 403
		const c = createIdentity(seed(3), profile);
		const tok = await issueToken(other, { holder: c.peerId, groups: ["visitors"], expires: new Date(Date.now() + 3_600_000) });
		const sc = await connectHello({ host: "127.0.0.1", port: Number(port) }, { profile, appKey: "test", seed: seed(3), remote: a.peerId }, { features: 0n, tokenRefs: tokenRefsOf([tok]) });
		const cc = serveRpc(sc, createService([]), { tokens: [tok] });
		t.after(() => closeRpc(cc));
		assert.equal(await invokeName(cc, "echo", ["c"]), "c", "C is admitted with its token");
		assert.equal(await outcome(invoke(cc, RENEW, [])), `${CODE.forbidden} no redemption`);

		// revocation over the admin API hits old and new
		const adminPath = local ?? join(aDir, "node.sock");
		const asc = await connectHello({ path: adminPath }, { profile, appKey: "test", seed: seed(9), remote: a.peerId }, { features: 0n, tokenRefs: [] });
		const adm: RpcConn = serveRpc(asc, createService([]), {});
		t.after(() => closeRpc(adm));
		const id = (await invokeName(adm, "admin.invites.ls", []) as Array<{ [k: string]: Value }>)[0]!["id"] as string;
		assert.equal(await invokeName(adm, "admin.invites.revoke", [id]), 2);
		assert.equal(await outcome(invoke(conn, RENEW, [])), `${CODE.forbidden}`, "no longer admitted");
	});
}

test("the counter-token is renewed, too, at the one who gave it (IW3)", async (t) => {
	const invite = { invite: { groups: ["visitors"] } };
	const [aDir, bDir] = [nodeDir(t, 1, "classic", invite), nodeDir(t, 2, "classic", invite)];
	const a = await runNode(join(aDir, "node.json"), { methods });
	t.after(() => void a.close());
	const b = await runNode(join(bDir, "node.json"), { methods });
	t.after(() => void b.close());
	const ma = parseMultiaddr(`/ip4/127.0.0.1/tcp/${a.addresses[0]!.split(":").at(-1)}`);
	const { text } = createInvite(aDir, { groups: ["visitors"], confirm: false }, a.peerId, "test", [ma], { groups: ["visitors"], mutual: true }, Math.floor(Date.now() / 1000));
	await b.acceptInvite(text, { backGroups: ["visitors"] });
	const held = () => {
		const files = readdirSync(join(aDir, "held")).filter((x) => /^[0-9a-f]{32}$/.test(x));
		assert.equal(files.length, 1);
		return { ref: files[0]!, from: loadHeldFrom(heldDir(join(aDir, "node.json")), fromHex(files[0]!))! };
	};
	const before = held();
	assert.deepEqual([toHex(before.from.peer), before.from.back], [toHex(b.peerId), inviteRecordId(loadInviteRecords(aDir)[0]!)]);
	// 61 of 90 days later, by the clock of both
	const r = loadInviteRecords(bDir)[0]!;
	r.redeemed[0]!.until -= 61 * 86_400;
	saveInviteRecord(bDir, r);
	const later = Date.now() + 61 * 86_400_000;
	assert.equal(await renewInvites(a, later), 1);
	const after = held();
	assert.notEqual(after.ref, before.ref);
	assert.deepEqual(after.from, { ...before.from, at: Math.floor(later / 1000) });
});
