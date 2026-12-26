// Who is out stays out (SPEC 2.6, PLANUNG GS83 to GS85): a thief with a lost device keeps nothing, a
// founder never becomes the guest of its guest, and nobody who is excluded comes back through an
// invitation it knows. Same cases in go/key_out_test.go and rust/tests/key_out.rs.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundleFromValue, tokenRefsOf } from "./access.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config-load.ts";
import { createIdentity } from "./identity.ts";
import { inviteCodeHash, inviteText as inviteOf, parseInvite } from "./invite.ts";
import { saveInviteRecord } from "./invite-records.ts";
import { createInvite, inviteRecordId, issueInviteToken, loadInviteRecords, loadInviteRoot, revokeRedemptions, storeInviteRecord } from "./invites.ts";
import { learnKeys } from "./key-share.ts";
import { loadKeyTodo } from "./key-todo.ts";
import { followsInviter, goneInviters, isOrphan, keyRole, type KeyTrust, ownRootOf, trustsRenewal } from "./key-trust.ts";
import { LOCAL_PIPE_PREFIX } from "./local.ts";
import { METHOD } from "./manifest.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { loadHeldFrom, nodeFromConfig } from "./node.ts";
import { createKeyRing, isExcluded, loadKeyRing, makeRenewal, RENEWALS_FILE, ringAt, takeRenewal } from "./renewals.ts";
import { createRoot } from "./roots.ts";
import { closeRpc, createService, invoke, invokeName, isCallError, type RpcConn, serveRpc, type ServiceMethod } from "./rpc.ts";
import { acceptFollowing, runNode, type RunningNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
type Node = { dir: string; local: string; n: RunningNode };
const seed = (b: number) => new Uint8Array(32).fill(b);
const peer = (b: number) => createIdentity(seed(b), "classic").peerId;
const methods: ServiceMethod[] = [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }];
const nowS = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e) => (isCallError(e) ? `${e.callCode} ${e.callMessage ?? ""}`.trim() : String(e)));

async function start(t: T, b: number): Promise<Node> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-out-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
	writeFileSync(join(dir, "node.seed"), `${toHex(seed(b))}\n`);
	writeFileSync(join(dir, "access.datalog"), 'group_right("family", "echo");\n');
	const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}out-${randomBytes(6).toString("hex")}` : join(dir, "node.sock");
	const cfg = { v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], roots: [], mdns: false, local, access: "access.datalog", invite: { groups: ["family"], confirm: false }, limits: { datalogTimeMs: 1000, admissionS: 1 } };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	const n = await runNode(join(dir, "node.json"), { methods, keyTickMs: 20 });
	t.after(() => void n.close());
	return { dir, local, n };
}
const port = (x: Node) => Number(x.n.addresses[0]!.split(":").at(-1));
const tcp = (x: Node) => ({ host: "127.0.0.1", port: port(x) });
const inviteText = (x: Node, o: object = {}) => createInvite(x.dir, { groups: ["family"], confirm: false }, x.n.peerId, "one", [parseMultiaddr(`/ip4/127.0.0.1/tcp/${port(x)}`)], { groups: ["family"], ...o }, nowS()).text;
const inviteCode = (x: Node, o: object = {}) => parseInvite(inviteText(x, o)).code;
async function client(t: T, at: { path: string } | { host: string; port: number }, remote: Uint8Array, b: number, tokens: TokenBundle[] = []): Promise<RpcConn> {
	const sc = await connectHello(at, { profile: "classic", appKey: "one", seed: seed(b), remote }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, createService([]), { tokens });
	t.after(() => closeRpc(c));
	return c;
}
const admin = (t: T, x: Node) => client(t, { path: x.local }, x.n.peerId, 9);
const redeem = (c: RpcConn, code: Uint8Array) => outcome(invoke(c, METHOD.invite, [code]));
const usesOf = (x: Node, code: Uint8Array) => loadInviteRecords(x.dir).find((r) => toHex(r.codeHash) === toHex(inviteCodeHash(code)))?.uses;
async function trustOf(dir: string): Promise<KeyTrust> {
	const setup = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	return { setup, ownRoot: ownRootOf(setup), named: new Set(), calls: () => [] };
}

test("a thief with a lost device: what the other device gave on its word goes with the report", async (t) => {
	// H and L are own devices of one person; L is the one that gets stolen
	const [h, l] = [await start(t, 1), await start(t, 2)];
	assert.equal((await l.n.acceptInvite(inviteText(h, { device: true }), { device: true })).device, true);

	// the thief has L's folder: with L's invitation root it issues a token for a key pair of its own, due at once
	const lRoot = loadInviteRoot(l.dir, "classic");
	const stolen: TokenBundle = { token: (await issueInviteToken(lRoot, { holder: peer(7), groups: ["family"], validS: 3600 }, nowS() - 2700)).token };
	// for it H, the honest device, gives a token of its own root (EL24)
	const c1 = await client(t, tcp(h), h.n.peerId, 7, [stolen]);
	assert.equal(await invokeName(c1, "echo", ["hi"]), "hi");
	const fresh = bundleFromValue(((await invokeName(c1, "node.invite.renew", [tokenRef(stolen.token)])) as Value[])[1]!)!;
	closeRpc(c1);
	const given = loadInviteRecords(h.dir).filter((r) => r.redeemed.some((x) => toHex(x.peer) === toHex(peer(7))));
	assert.deepEqual(given.map((r) => [r.uses, r.via?.map(toHex)]), [[0, [toHex(l.n.peerId)]]]);
	// a record as a node before 0.162 wrote it, without the device: it counts for each of them
	const hRoot = loadInviteRoot(h.dir, "classic");
	const older = await issueInviteToken(hRoot, { holder: peer(8), groups: ["family"], validS: 3600 }, nowS());
	const s = nowS();
	saveInviteRecord(h.dir, { codeHash: inviteCodeHash(randomBytes(16)), groups: ["family"], uses: 0, expires: s, validS: 3600, flags: 0, anywhere: true, created: s, label: null, net: null, redeemed: [{ peer: peer(8), time: s, until: s + 3600, tokens: [{ token: older.token }] }] });
	const c8 = await client(t, tcp(h), h.n.peerId, 8, [{ token: older.token }]);
	assert.equal(await invokeName(c8, "echo", ["hi"]), "hi");
	closeRpc(c8);

	// the owner reports L lost on H: new key, L and its root are excluded, and both tokens are revoked
	const lost = (await invokeName(await admin(t, h), "admin.invites.lost", [l.n.peerId])) as { [k: string]: Value };
	assert.deepEqual([lost.renewed, lost.revoked], [true, 3], "the token of L, and the two given for a token of another device");
	const ring = loadKeyRing(join(h.dir, RENEWALS_FILE), "one");
	assert.deepEqual([isExcluded(ring, l.n.peerId), isExcluded(ring, lRoot.rootId), ringAt(ring, Date.now()).accept.length], [true, true, 2]);
	assert.deepEqual(loadInviteRecords(h.dir).flatMap((r) => r.redeemed), [], "no record is left");
	for (const [b, tokens] of [[7, [stolen]], [7, [fresh]], [8, [{ token: older.token }]]] as Array<[number, TokenBundle[]]>) {
		const c = await client(t, tcp(h), h.n.peerId, b, tokens);
		assert.match(await outcome(invokeName(c, "echo", ["x"])), /^(403|502)/, "no call any more");
		const mine = createKeyRing("one");
		await learnKeys(c, mine).catch(() => false);
		assert.equal(ringAt(mine, Date.now()).accept.length, 1, "and no new key");
		closeRpc(c);
	}
});

test("a founder whose invitation records are gone stays the founder, also if it accepts an invitation of its guest", async (t) => {
	const [founder, guest] = [await start(t, 1), await start(t, 2)];
	await guest.n.acceptInvite(inviteText(founder));
	const roles = async () => [keyRole(await trustOf(founder.dir)).role, keyRole(await trustOf(guest.dir)).role];
	const noted = (x: Node) => (({ guest, founder }) => [guest, founder])(loadKeyTodo(x.dir));
	assert.deepEqual([await roles(), noted(founder), noted(guest)], [["leads", "follows"], [false, true], [true, false]]);

	// the founder revokes that invitation (the same when its tokens run out): no record is left of it
	assert.equal(await invokeName(await admin(t, founder), "admin.invites.revoke", [inviteRecordId(loadInviteRecords(founder.dir)[0]!)]), 1);
	assert.equal(loadInviteRecords(founder.dir).length, 0);
	// the guest, still in the network, invites the founder
	await founder.n.acceptInvite(inviteText(guest));
	assert.deepEqual([await roles(), noted(founder), noted(guest)], [["leads", "follows"], [false, true], [true, false]]);

	// and what the guest signs counts for nothing at the founder
	const [f, g] = [await trustOf(founder.dir), await trustOf(guest.dir)];
	const { entry, key } = makeRenewal(g.setup.keys.ring, { root: loadInviteRoot(guest.dir, "classic") }, Date.now(), { fast: true, out: [peer(5)] });
	assert.notEqual(takeRenewal(f.setup.keys.ring, entry, [key], Date.now(), (r, e) => trustsRenewal(f, guest.n.peerId, r, e)), "ok");
	assert.equal(isExcluded(f.setup.keys.ring, peer(5)), false);
});

test("whoever is excluded does not come back through an invitation it knows, and a revoked token closes its invitation", async (t) => {
	const founder = await start(t, 1);
	const adm = await admin(t, founder);
	const as = (b: number) => client(t, tcp(founder), founder.n.peerId, b);
	const group = inviteCode(founder, { uses: 5 });
	// Mallory (3) and an honest peer (5) redeem the invitation of the group
	assert.deepEqual([await redeem(await as(3), group), await redeem(await as(5), group)], ["ok", "ok"]);
	// the founder excludes Mallory: her own key pair no longer gets through
	await invokeName(adm, "admin.key.renew", [{ out: [peer(3)] }]);
	const ring = loadKeyRing(join(founder.dir, RENEWALS_FILE), "one");
	assert.equal(isExcluded(ring, peer(3)), true);
	await assert.rejects(as(3), /handshake failed/);
	// with a new key pair she tries the same invitation once more: it is closed, for everybody
	assert.equal(usesOf(founder, group), 3);
	const again = await as(4);
	assert.equal(await redeem(again, group), "403 invite");
	assert.equal(usesOf(founder, group), 0);
	const got = createKeyRing("one");
	await learnKeys(again, got).catch(() => false);
	assert.equal(ringAt(got, Date.now()).accept.length, 1, "no new key for her");
	assert.equal(await redeem(await as(6), group), "403 invite");
	// who had redeemed it before keeps its token and gets it once more
	assert.equal(await redeem(await as(5), group), "ok");

	// a revoked token: the invitation it came from is closed, the other tokens of it stay
	const two = inviteCode(founder, { uses: 5 });
	assert.deepEqual([await redeem(await as(10), two), await redeem(await as(11), two)], ["ok", "ok"]);
	const id = inviteRecordId(loadInviteRecords(founder.dir).find((r) => toHex(r.codeHash) === toHex(inviteCodeHash(two)))!);
	assert.equal(await invokeName(adm, "admin.invites.revoke", [id, peer(10)]), 1);
	assert.equal(usesOf(founder, two), 0);
	assert.deepEqual([await redeem(await as(10), two), await redeem(await as(12), two), await redeem(await as(11), two)], ["403 invite", "403 invite", "ok"]);
});

test("whoever waits to be excluded stays on the list, unless it gets an invitation made after that", async (t) => {
	const founder = await start(t, 1);
	const adm = await admin(t, founder);
	const [own, open] = [inviteCode(founder), inviteCode(founder, { uses: 20 })]; // one for Mallory alone, one for the whole group
	const mallory = await client(t, tcp(founder), founder.n.peerId, 3);
	assert.equal(await redeem(mallory, own), "ok");
	// the key was renewed a moment ago, so the exclusion of Mallory waits for the next key
	await invokeName(adm, "admin.key.renew", [{}]);
	assert.equal(((await invokeName(adm, "admin.key.renew", [{ later: true, out: [peer(3)] }])) as { from: number | null }).from, null);
	const waiting = async () => ((await invokeName(adm, "admin.key.status", [])) as { waiting: unknown[] }).waiting.length;
	assert.equal(await waiting(), 1);
	// she still knows the invitation of the group: it is not for her, and it is closed
	await sleep(1100);
	assert.equal(await redeem(mallory, open), "403 invite");
	assert.equal(usesOf(founder, open), 0);
	await sleep(200);
	assert.equal(await waiting(), 1);
	// the founder changes its mind and gives her a new invitation: she does not wait any more
	assert.equal(await redeem(mallory, inviteCode(founder)), "ok");
	for (let i = 0; i < 100 && (await waiting()) > 0; i++) await sleep(20);
	assert.equal(await waiting(), 0);
	assert.equal(isExcluded(loadKeyRing(join(founder.dir, RENEWALS_FILE), "one"), peer(3)), false);
});

test("revoking by hand closes an invitation that is still open", async (t) => {
	const founder = await start(t, 1);
	const code = inviteCode(founder, { uses: 2 });
	assert.equal(await redeem(await client(t, tcp(founder), founder.n.peerId, 3), code), "ok");
	await founder.n.close();
	// with the node stopped, as `alligator` does it in the folder
	const setup = await nodeFromConfig(await loadNodeConfig(join(founder.dir, "node.json")));
	const r = loadInviteRecords(founder.dir)[0]!;
	assert.deepEqual([r.uses, revokeRedemptions(setup, r, () => true), r.uses], [1, 1, 0]);
	storeInviteRecord(founder.dir, r, nowS());
	assert.deepEqual(loadInviteRecords(founder.dir), [], "nothing is left of it: no use, no token");
});

test("a guest does not go down with the one who brought it in: it follows a new inviting node if told so (NS5)", async (t) => {
	const [founder, mallory, carol] = [await start(t, 1), await start(t, 3), await start(t, 4)];
	await mallory.n.acceptInvite(inviteText(founder));
	await carol.n.acceptInvite(inviteText(mallory));
	await invokeName(await admin(t, founder), "admin.key.renew", [{ out: [mallory.n.peerId] }]);
	const ring = () => loadKeyRing(join(carol.dir, RENEWALS_FILE), "one");
	const follows = async () => (await trustOf(carol.dir)).setup.held.map((b) => loadHeldFrom(join(carol.dir, "held"), tokenRef(b.token))).filter((f) => f?.key).map((f) => toHex(f!.peer));

	// a new invitation alone changes nothing: whom a node follows is not for others to decide
	await carol.n.acceptInvite(inviteText(founder));
	await sleep(300);
	assert.deepEqual([ring().renewals.length, await follows()], [0, [toHex(mallory.n.peerId)]]);
	// the invitation may name a newer key that Carol has missed: with `follow` the handshake decides
	const [net, at] = ["two", parseMultiaddr(`/ip4/127.0.0.1/tcp/${port(founder)}`)];
	const newer = (addr = at) => createInvite(founder.dir, { groups: ["family"], confirm: false }, founder.n.peerId, net, [addr], { groups: ["family"], net: true }, nowS()).text;
	const other = "400 invitation for another network";
	assert.equal(await outcome(carol.n.acceptInvite(newer())), other);
	const nowhere = parseInvite(newer(parseMultiaddr("/ip4/127.0.0.1/tcp/1")));
	assert.equal(await outcome(acceptFollowing(carol.n, inviteOf({ ...nowhere, peerId: peer(9) }))), other);
	await acceptFollowing(carol.n, newer());
	for (let i = 0; i < 250 && !isExcluded(ring(), mallory.n.peerId); i++) await sleep(20);
	assert.deepEqual([isExcluded(ring(), mallory.n.peerId), ringAt(ring(), Date.now()).accept.length], [true, 2]);
	assert.deepEqual([[...new Set(await follows())], loadKeyTodo(carol.dir).guest], [[toHex(founder.n.peerId)], true]);

	// whoever renews the key itself follows nobody, also if told so
	assert.equal(await outcome(acceptFollowing(founder.n, inviteText(carol))), "400 this node renews the network key itself, it follows nobody");
	assert.equal(keyRole(await trustOf(founder.dir)).role, "leads");
});

test("once the token of the inviting node has run out or it is excluded, the next invitation counts by itself (NS5)", async (t) => {
	const [mallory, carol] = [await start(t, 3), await start(t, 4)];
	await carol.n.acceptInvite(inviteText(mallory, { validS: 3600 }));
	await carol.n.close();
	const at = async (ms: number) => nodeFromConfig(await loadNodeConfig(join(carol.dir, "node.json")), () => Date.now() + ms);
	const seen = async (n: Awaited<ReturnType<typeof at>>) => {
		const gone = await goneInviters(n);
		return [gone.size, isOrphan(n, gone), followsInviter(n, peer(1), gone), followsInviter(n, mallory.n.peerId, gone)];
	};
	assert.deepEqual(await seen(await at(0)), [0, false, false, true]);
	assert.deepEqual(await seen(await at(3_700_000)), [1, true, true, true]);
	// excluded by somebody whose word counts here
	const n = await at(0);
	const r = makeRenewal(n.keys.ring, { root: createRoot(seed(8), "classic") }, Date.now(), { fast: true, out: [mallory.n.peerId] });
	assert.equal(takeRenewal(n.keys.ring, r.entry, [r.key], Date.now(), () => ({ firm: [] })), "ok");
	assert.deepEqual(await seen(n), [1, true, true, true]);
});
