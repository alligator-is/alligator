/**
 * Own devices (PLANUNG step 4c.6b, EL23–EL25, IG1–IG12) with three nodes: H and L are own
 * devices (roots swapped, `invites/devices`), B a contact invited by H. B also calls at L,
 * renews at L when H is gone, a revocation on L reaches H (at once or at the next contact),
 * "H lost" on L tells B, and reports from others get `403`.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { parseInvite } from "./invite.ts";
import { createInvite, inviteRecordId, issueInviteToken, loadInviteDevices, loadInviteRecords, loadInviteRoot, saveInviteRecord } from "./invites.ts";
import { LOCAL_PIPE_PREFIX } from "./local.ts";
import { METHOD } from "./manifest.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, loadHeld, loadHeldFrom, removeHeld, saveHeld, saveHeldFrom, saveHeldRoot } from "./node.ts";
import { closeRpc, CODE, createService, invoke, invokeName, isCallError, type RpcConn, serveRpc, type ServiceMethod } from "./rpc.ts";
import { isExcluded, loadKeyRing, RENEWALS_FILE } from "./renewals.ts";
import { rootIdText } from "./roots.ts";
import { acceptDevice, runNode, type RunningNode } from "./run.ts";
import { connectHello } from "./transport.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const fail = (e: unknown) => (isCallError(e) ? (e.callMessage ? `${e.callCode} ${e.callMessage}` : `${e.callCode}`) : String(e));
const outcome = (p: Promise<unknown>) =>
	p.then(
		() => "ok",
		(e) => fail(e),
	);
const methods: ServiceMethod[] = [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }];
const nowS = () => Math.floor(Date.now() / 1000);
const get = (v: Value, k: string) => (v as { [key: string]: Value })[k];

type Node = { dir: string; local: string; n: RunningNode };

function nodeDir(t: T, b: number, profile: Profile): { dir: string; local: string } {
	const dir = mkdtempSync(join(tmpdir(), "alligator-devices-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
	writeFileSync(join(dir, "node.seed"), toHex(seed(b)) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "echo");\n');
	const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}devices-${randomBytes(6).toString("hex")}` : join(dir, "node.sock");
	const cfg = { v: 1, seed: "node.seed", appKey: "test", profile, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local, access: "access.datalog", invite: { groups: ["visitors"] }, limits: { datalogTimeMs: 1000, admissionS: 1 } };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	return { dir, local };
}

async function start(t: T, d: { dir: string; local: string }): Promise<Node> {
	const n = await runNode(join(d.dir, "node.json"), { methods });
	t.after(() => void n.close());
	return { ...d, n };
}

const maOf = (n: RunningNode) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":").at(-1)}`);

function inviteText(x: Node, o: Record<string, unknown>): string {
	return createInvite(x.dir, { groups: ["visitors"], confirm: false }, x.n.peerId, "test", [maOf(x.n)], { groups: ["visitors"], ...o }, nowS()).text;
}

async function client(t: T, at: { path: string } | { host: string; port: number }, profile: Profile, remote: Uint8Array, s: Uint8Array, tokens: TokenBundle[] = []): Promise<RpcConn> {
	const sc = await connectHello(at, { profile, appKey: "test", seed: s, remote }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, createService([]), { tokens });
	t.after(() => closeRpc(c));
	return c;
}

const tcp = (x: Node) => ({ host: "127.0.0.1", port: Number(x.n.addresses[0]!.split(":").at(-1)) });

async function until(f: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 1200; i++) {
		if (f()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail(what);
}

for (const profile of ["classic", "pq"] as const) {
	test(`${profile}: own devices H and L, contact B (EL23–EL25)`, async (t) => {
		const hd = nodeDir(t, 1, profile);
		const ld = nodeDir(t, 2, profile);
		const bd = nodeDir(t, 3, profile);
		let h = await start(t, hd);
		const l = await start(t, ld);
		let b = await start(t, bd);
		const admin = (x: Node, s = 9) => client(t, { path: x.local }, profile, x.n.peerId, seed(s));
		const adminL = await admin(l);

		// H invites L as an own device: the roots are swapped, both know the other
		const accL = await acceptDevice(l.n, inviteText(h, { device: true }));
		assert.equal(accL.device, true);
		assert.equal(accL.back, true);
		const hRoot = loadInviteRoot(hd.dir, profile).rootId;
		const lRoot = loadInviteRoot(ld.dir, profile).rootId;
		assert.deepEqual(loadInviteDevices(hd.dir).devices.map((x) => [toHex(x.peer), toHex(x.rootId), x.lost]), [[toHex(l.n.peerId), toHex(lRoot), false]]);
		assert.deepEqual(loadInviteDevices(ld.dir).devices.map((x) => [toHex(x.peer), toHex(x.rootId)]), [[toHex(h.n.peerId), toHex(hRoot)]]);
		const roots = (x: Node) => JSON.stringify(JSON.parse(readFileSync(join(x.dir, "node.json"), "utf8")).roots);
		assert.equal(roots(h), JSON.stringify([{ id: rootIdText(lRoot), scope: { prefixes: [], groups: ["visitors"] } }]));
		assert.equal(roots(l), JSON.stringify([{ id: rootIdText(hRoot), scope: { prefixes: [], groups: ["visitors"] } }]));
		const devs = (await invokeName(adminL, "admin.invites.devices", [])) as Value[];
		assert.equal(devs.length, 1);
		assert.equal(get(devs[0]!, "lost"), false);

		// H invites B (mutual, 1 h): anywhere by default now; B learns L as H's device
		const textB = inviteText(h, { mutual: true, validS: 3600 });
		assert.equal(loadInviteRecords(hd.dir).find((r) => r.validS === 3600)!.anywhere, true);
		const accB = await b.n.acceptInvite(textB, { backGroups: ["visitors"] });
		assert.deepEqual(accB.devices.map(toHex), [toHex(l.n.peerId)]);
		assert.deepEqual(loadHeldFrom(heldDir(join(bd.dir, "node.json")), accB.ref)!.devices!.map(toHex), [toHex(l.n.peerId)]);

		// B calls at L with H's token
		const bToL = await b.n.dial(l.n.peerId, [maOf(l.n)]);
		assert.equal(await invokeName(bToL, "echo", ["l"]), "l");

		// C redeems at H and L; revoking C on L reaches H at once
		const c = await client(t, tcp(h), profile, h.n.peerId, seed(4));
		assert.equal(await outcome(invoke(c, METHOD.invite, [parseInvite(inviteText(h, {})).code])), "ok");
		const cl = await client(t, tcp(l), profile, l.n.peerId, seed(4));
		assert.equal(await outcome(invoke(cl, METHOD.invite, [parseInvite(inviteText(l, {})).code])), "ok");
		const cId = createIdentity(seed(4), profile).peerId;
		const redeemedBy = (dir: string, p: Uint8Array) => loadInviteRecords(dir).filter((r) => r.redeemed.some((x) => toHex(x.peer) === toHex(p)));
		const recC = redeemedBy(ld.dir, cId)[0]!;
		assert.equal(await invokeName(adminL, "admin.invites.revoke", [inviteRecordId(recC)]), 1);
		await until(() => redeemedBy(hd.dir, cId).length === 0, "H revokes C too");

		// a report from a peer that is no own device: 403
		assert.equal(await outcome(invoke(cl, 75, [cId])), `${CODE.forbidden}`, "C is no longer admitted");
		assert.equal(await outcome(invoke(bToL, 76, [h.n.peerId])), `${CODE.forbidden} not an own device`);

		// H is gone, and B's token is 45 minutes old: B renews at L (first H, then L), the new one comes from L's root
		const hAddr = h.n.addresses[0]!;
		await h.n.close();
		assert.equal(await b.n.renewInvites(Date.now() + 2_700_000), 0, "due by B's clock, but not by that of L (IW1)");
		await b.n.close();
		const bHeld = heldDir(join(bd.dir, "node.json"));
		const aged = await issueInviteToken(loadInviteRoot(hd.dir, profile), { holder: b.n.peerId, groups: ["visitors"], validS: 3600 }, nowS() - 2700);
		saveHeld(bHeld, aged);
		saveHeldRoot(bHeld, tokenRef(aged.token), hRoot);
		saveHeldFrom(bHeld, tokenRef(aged.token), { ...loadHeldFrom(bHeld, accB.ref)!, at: nowS() - 2700 });
		removeHeld(bHeld, accB.ref);
		b = await start(t, bd);
		await b.n.dial(l.n.peerId, [maOf(l.n)]);
		assert.equal(await b.n.renewInvites(), 1);
		const fromOf = (x: TokenBundle) => loadHeldFrom(bHeld, tokenRef(x.token));
		const renewed = loadHeld(bHeld).find((x) => toHex(fromOf(x)?.peer ?? new Uint8Array()) === toHex(l.n.peerId));
		assert.ok(renewed, "the renewed token comes from L");
		const fromL = fromOf(renewed)!;
		assert.deepEqual(fromL.devices!.map(toHex), [toHex(h.n.peerId)]);
		assert.equal(toHex(fromL.inviter!), toHex(h.n.peerId), "B still knows who invited");
		const [recB, ...more] = redeemedBy(ld.dir, b.n.peerId);
		assert.deepEqual([recB!.validS, recB!.via!.map(toHex), more.length], [3600, [toHex(h.n.peerId)], 0], "L has a record for B, with the validity H gave");
		const bToL2 = await b.n.dial(l.n.peerId, [maOf(l.n)]);
		assert.equal(await invokeName(bToL2, "echo", ["l2"]), "l2");

		// D redeems at L; revoking D while H is away waits, then goes out at the next contact
		const dl = await client(t, tcp(l), profile, l.n.peerId, seed(5));
		assert.equal(await outcome(invoke(dl, METHOD.invite, [parseInvite(inviteText(l, {})).code])), "ok");
		const dId = createIdentity(seed(5), profile).peerId;
		assert.equal(await invokeName(adminL, "admin.invites.revoke", [inviteRecordId(redeemedBy(ld.dir, dId)[0]!)]), 1);
		assert.equal(get(((await invokeName(adminL, "admin.invites.devices", [])) as Value[])[0]!, "waiting"), 1);
		h = await start(t, hd);
		assert.notEqual(h.n.addresses[0], hAddr);
		await l.n.dial(h.n.peerId, [maOf(h.n)]);
		await until(() => loadInviteDevices(ld.dir).devices[0]!.todo.length === 0, "delivered at the next contact");
		await h.n.close();

		// H lost on L: H's root goes, L revokes its token for H and the one it gave B for a token of H's root
		// (a thief with H could have asked for one like it), B is told and revokes its counter-token
		const lost = await invokeName(adminL, "admin.invites.lost", [h.n.peerId]);
		assert.equal(get(lost, "revoked"), 2, "the token for H, and the one L renewed for it");
		assert.equal(redeemedBy(ld.dir, b.n.peerId).length, 0, "L has no record for B any more");
		assert.equal(get(lost, "waiting"), 0, "B got node.invite.gone at once");
		assert.equal(get(lost, "renewed"), true, "the network gets a new key");
		assert.equal(roots(l), "[]");
		assert.equal(loadInviteDevices(ld.dir).devices[0]!.lost, true);
		assert.equal(redeemedBy(bd.dir, h.n.peerId).length, 0, "B revoked its counter-token for H");
		assert.deepEqual(fromOf(renewed)!.lost!.map(toHex), [toHex(h.n.peerId)], "B marks H lost");
		assert.equal(await outcome(invokeName(adminL, "admin.invites.lost", [h.n.peerId])), `${CODE.badRequest} device already lost`);
		assert.equal(await outcome(invokeName(adminL, "admin.invites.lost", [b.n.peerId])), `${CODE.notFound} unknown device`);

		// H can no longer report L lost: it is excluded, L does not even finish the handshake (2.6)
		const hSeed = new Uint8Array(Buffer.from(readFileSync(join(hd.dir, "node.seed"), "utf8").trim(), "hex"));
		const hHeld = loadHeld(heldDir(join(hd.dir, "node.json")));
		await assert.rejects(client(t, tcp(l), profile, l.n.peerId, hSeed, hHeld), /handshake failed/);
		assert.ok(isExcluded(loadKeyRing(join(ld.dir, RENEWALS_FILE), "test"), h.n.peerId));
		// all B had rested on the word of H: it does not get the new key (IW1); a new invitation brings it back
		assert.equal(await outcome(invokeName(bToL2, "echo", ["l3"])), `${CODE.forbidden}`);
		assert.equal(loadKeyRing(join(bd.dir, RENEWALS_FILE), "test").renewals.length, 0);
		await b.n.acceptInvite(inviteText(l, {}));
		await until(() => isExcluded(loadKeyRing(join(bd.dir, RENEWALS_FILE), "test"), h.n.peerId), "B heard of it");
		await assert.rejects(client(t, tcp(b), profile, b.n.peerId, hSeed, hHeld), /handshake failed/);
	});
}

test("a revocation reaches the other device before its old token can be renewed there (IW1)", async (t) => {
	const h = await start(t, nodeDir(t, 1, "classic"));
	const l = await start(t, nodeDir(t, 2, "classic"));
	await acceptDevice(l.n, inviteText(h, { device: true }));
	// a guest of H whose token is due, H has it in a record
	const guest = createIdentity(seed(4), "classic").peerId;
	const aged = await issueInviteToken(loadInviteRoot(h.dir, "classic"), { holder: guest, groups: ["visitors"], validS: 3600 }, nowS() - 2700);
	inviteText(h, { validS: 3600 });
	const r = loadInviteRecords(h.dir).find((x) => x.validS === 3600)!;
	r.redeemed.push({ peer: guest, time: nowS() - 2700, until: nowS() + 900, tokens: [aged] });
	saveInviteRecord(h.dir, r);
	const c = await client(t, tcp(l), "classic", l.n.peerId, seed(4), [aged]);
	assert.equal(await invokeName(c, "echo", [1]), 1);
	const adminH = await client(t, { path: h.local }, "classic", h.n.peerId, seed(9));
	assert.equal(await invokeName(adminH, "admin.invites.revoke", [inviteRecordId(r), guest]), 1);
	await until(() => loadInviteDevices(h.dir).devices[0]!.todo.length === 0, "L was told");
	assert.equal(await outcome(invoke(c, 66, [tokenRef(aged.token)])), `${CODE.forbidden}`, "no longer admitted");
	assert.equal(await outcome(invokeName(c, "echo", [2])), `${CODE.forbidden}`);
});
