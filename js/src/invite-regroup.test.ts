/**
 * Other groups for a single redemption (SPEC 2, PLANUNG GR1): what is taken away ends at once, the new
 * token counts at A before the peer has it, B fetches it by itself, the limits of `admin.invites.regroup`,
 * own devices and older nodes.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import type { Profile } from "./identity.ts";
import { createInvite, DEVICE_OP_RENEWED, inviteRecordId, type InviteRecord, loadInviteDevices, loadInviteRecords, saveInviteRecord } from "./invites.ts";
import { LOCAL_PIPE_PREFIX } from "./local.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, loadHeld } from "./node.ts";
import { inspectToken } from "./roots.ts";
import { closeRpc, createService, invoke, invokeName, isCallError, type RpcConn, serveRpc, type ServiceMethod } from "./rpc.ts";
import { acceptDevice, renewInvites, runNode, type RunningNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
type Node = { dir: string; local: string; n: RunningNode };

const seed = (b: number) => new Uint8Array(32).fill(b);
const nowS = () => Math.floor(Date.now() / 1000);
const get = (v: Value, k: string) => (v as { [key: string]: Value })[k];
const outcome = (p: Promise<unknown>) =>
	p.then(
		(v) => (typeof v === "number" ? v : "ok"),
		(e) => (isCallError(e) ? `${e.callCode} ${e.callMessage ?? ""}`.trim() : String(e)),
	);
const methods: ServiceMethod[] = ["read", "write", "more"].map((name, i) => ({ name, id: 8 + i, handler: () => name }));
const GROUPS = ["readers", "writers", "others", "fourth", "fifth"];

function nodeDir(t: T, b: number, profile: Profile): { dir: string; local: string } {
	const dir = mkdtempSync(join(tmpdir(), "alligator-regroup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
	writeFileSync(join(dir, "node.seed"), toHex(seed(b)) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("readers", "read");\ngroup_right("writers", "write");\ngroup_right("others", "more");\n');
	const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}regroup-${randomBytes(6).toString("hex")}` : join(dir, "node.sock");
	const cfg = { v: 1, seed: "node.seed", appKey: "test", profile, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local, access: "access.datalog", invite: { groups: GROUPS }, limits: { datalogTimeMs: 1000, admissionS: 1 } };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	return { dir, local };
}

async function start(t: T, d: { dir: string; local: string }): Promise<Node> {
	const n = await runNode(join(d.dir, "node.json"), { methods });
	t.after(() => void n.close());
	return { ...d, n };
}

const maOf = (x: Node) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${x.n.addresses[0]!.split(":").at(-1)}`);
const inviteText = (x: Node, groups: string[], o: Record<string, unknown> = {}) =>
	createInvite(x.dir, { groups: GROUPS, confirm: false }, x.n.peerId, "test", [maOf(x)], { groups, ...o }, nowS()).text;

async function client(t: T, at: { path: string } | { host: string; port: number }, profile: Profile, remote: Uint8Array, s: Uint8Array, tokens: TokenBundle[] = [], own: ServiceMethod[] = []): Promise<RpcConn> {
	const sc = await connectHello(at, { profile, appKey: "test", seed: s, remote }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, createService(own), { tokens });
	t.after(() => closeRpc(c));
	return c;
}
const admin = (t: T, x: Node, profile: Profile) => client(t, { path: x.local }, profile, x.n.peerId, seed(99));
const tcp = (x: Node) => ({ host: "127.0.0.1", port: Number(x.n.addresses[0]!.split(":").at(-1)) });

async function until(f: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (f()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail(what);
}

/** Waits until no connection with this peer is open at `x`. */
async function goneAt(adm: RpcConn, peer: Uint8Array): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if ((get(await invokeName(adm, "admin.privacy.export", [peer]), "connections") as Value[]).length === 0) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail("still connected");
}

/** What the peer behind `c` may do. */
async function may(c: RpcConn): Promise<string> {
	const out: string[] = [];
	for (const m of ["read", "write", "more"]) if ((await outcome(invokeName(c, m, []))) === "ok") out.push(m);
	return out.join();
}

const heldOf = (x: Node) => loadHeld(heldDir(join(x.dir, "node.json")));
/** The groups of the only token in `held/`. */
async function heldGroups(x: Node, rootId: Uint8Array): Promise<string> {
	const held = heldOf(x);
	assert.equal(held.length, 1, "one token in held/");
	return [...(await inspectToken(held[0]!.token, rootId)).blocks[0]!.code.matchAll(/group\("(\w+)"\)/g)].map((m) => m[1]).join();
}

for (const profile of ["classic", "pq"] as const) {
	test(`${profile}: a group is taken away, one is added, and the peer fetches its token itself (GR1)`, async (t) => {
		const [ad, bd] = [nodeDir(t, 1, profile), nodeDir(t, 2, profile)];
		let a = await start(t, ad);
		let b = await start(t, bd);
		const acc = await b.n.acceptInvite(inviteText(a, ["readers", "writers"], { uses: 5 }));
		const id = inviteRecordId(loadInviteRecords(ad.dir)[0]!);
		const record = () => loadInviteRecords(ad.dir)[0]!;
		let adm = await admin(t, a, profile);
		assert.equal(await may(acc.conn), "read,write");
		const first = toHex(acc.ref);

		// the same groups: nothing happens
		assert.equal(await invokeName(adm, "admin.invites.regroup", [id, b.n.peerId, ["writers", "readers"]]), 0);
		assert.deepEqual([record().redeemed[0]!.groups, record().redeemed[0]!.tokens.length], [undefined, 1]);

		// one more: nothing is revoked, the invitation stays open
		assert.equal(await invokeName(adm, "admin.invites.regroup", [id, b.n.peerId, ["readers", "writers", "others"]]), 0);
		assert.equal(await may(acc.conn), "read,write,more", "at once, on the same connection");
		await until(() => heldOf(b).length === 1 && toHex(tokenRef(heldOf(b)[0]!.token)) !== first, "B fetches the new token");
		assert.equal(await heldGroups(b, acc.rootId), "readers,writers,others");
		assert.deepEqual([record().uses, record().redeemed[0]!.tokens.length], [4, 2], "the first still holds and can be revoked");
		const ls = (await invokeName(adm, "admin.invites.ls", [])) as Value[];
		assert.deepEqual([get(ls[0]!, "groups"), get((get(ls[0]!, "redeemed") as Value[])[0]!, "groups")], [["readers", "writers"], ["readers", "writers", "others"]]);

		// two are taken away: both tokens so far are revoked, the invitation is closed
		const second = toHex(tokenRef(heldOf(b)[0]!.token));
		const old = heldOf(b);
		assert.equal(await invokeName(adm, "admin.invites.regroup", [id, b.n.peerId, ["readers"]]), 2);
		assert.equal(await may(acc.conn), "read");
		assert.equal(record().uses, 0);
		await until(() => heldOf(b).length === 1 && toHex(tokenRef(heldOf(b)[0]!.token)) !== second, "B fetches it again");
		assert.equal(await heldGroups(b, acc.rootId), "readers");
		assert.ok(record().redeemed[0]!.until > nowS() + 80 * 86_400);

		// B is away and its groups change; A starts again; the old token opens nothing any more, the peer ID does
		await b.n.close();
		assert.equal(await invokeName(adm, "admin.invites.regroup", [id, b.n.peerId, ["writers"]]), 1);
		await a.n.close();
		a = await start(t, ad);
		adm = await admin(t, a, profile);
		const raw = await client(t, tcp(a), profile, a.n.peerId, seed(2), old);
		assert.equal(await may(raw), "write", "a node that knows nothing of it has the new groups here");
		closeRpc(raw);
		const stranger = await client(t, tcp(a), profile, a.n.peerId, seed(3), old);
		assert.notEqual(await outcome(invokeName(stranger, "write", [])), "ok", "somebody else with the same token has nothing");
		b = await start(t, bd);
		const conn = await b.n.dial(a.n.peerId, [maOf(a)]);
		assert.equal(await may(conn), "write");
		const last = toHex(tokenRef(record().redeemed[0]!.tokens.at(-1)!.token));
		await until(() => heldOf(b).some((x) => toHex(tokenRef(x.token)) === last), "fetched on the next connection");
		assert.equal(await heldGroups(b, acc.rootId), "writers");

		// what the node stores about the peer names the groups; after revoking, nothing counts any more
		const data = await invokeName(adm, "admin.privacy.export", [b.n.peerId]);
		assert.deepEqual(get((get(data, "invites") as Value[])[0]!, "groups"), ["writers"]);
		assert.equal(await invokeName(adm, "admin.invites.revoke", [id, b.n.peerId]), 1, "only the one that still held");
		assert.equal(await may(conn), "");
		const again = await client(t, tcp(a), profile, a.n.peerId, seed(2), heldOf(b));
		assert.notEqual(await outcome(invokeName(again, "write", [])), "ok");
	});
}

test("the limits of admin.invites.regroup (GR1)", async (t) => {
	const [a, b, l] = [await start(t, nodeDir(t, 1, "classic")), await start(t, nodeDir(t, 2, "classic")), await start(t, nodeDir(t, 3, "classic"))];
	await b.n.acceptInvite(inviteText(a, ["readers"]));
	const id = inviteRecordId(loadInviteRecords(a.dir)[0]!);
	const adm = await admin(t, a, "classic");
	const regroup = (...args: Value[]) => outcome(invokeName(adm, "admin.invites.regroup", args));
	const p = b.n.peerId;
	assert.equal(await regroup(id, p), "400 args[2]: missing");
	assert.equal(await regroup("x", p, ["readers"]), "400 id must be 16 lowercase hex characters");
	assert.equal(await regroup("0000000000000000", p, ["readers"]), "404 unknown invitation");
	assert.match(String(await regroup(id, "x", ["readers"])), /^400 args\[1\]/);
	assert.equal(await regroup(id, seed(1), ["readers"]), "400 not a valid peer ID");
	for (const g of ["readers", [], GROUPS]) assert.match(String(await regroup(id, p, g)), /^400 args\[2\]/);
	assert.equal(await regroup(id, p, ["readers", "admins"]), "400 args[2][1]: scope");
	assert.equal(await regroup(id, p, ["readers", "readers"]), "400 args[2][1]: duplicate");
	assert.equal(await regroup(id, p, ["a b"]), "400 args[2][0]: not a valid group name");
	assert.equal(await regroup(id, l.n.peerId, ["readers"]), "404 peer has no running redemption");
	assert.deepEqual(loadInviteRecords(a.dir)[0]!.redeemed[0]!.groups, undefined, "nothing was changed");

	// one that is over, one renewed for another device, an own device
	const r = loadInviteRecords(a.dir)[0]!;
	const save = (o: Partial<InviteRecord>) => saveInviteRecord(a.dir, { ...r, ...o });
	save({ redeemed: [{ ...r.redeemed[0]!, until: nowS() - 1 }] });
	assert.equal(await regroup(id, p, ["writers"]), "404 peer has no running redemption");
	save({ via: [l.n.peerId] });
	assert.equal(await regroup(id, p, ["writers"]), "400 renewed for another device: change it there");
	save({});
	await acceptDevice(l.n, inviteText(a, ["readers"], { device: true }));
	const own = loadInviteRecords(a.dir).find((x) => inviteRecordId(x) !== id)!;
	assert.equal(await regroup(inviteRecordId(own), l.n.peerId, ["readers"]), "400 an own device has all groups");

	// only the inviting node may say that something was changed, and the call carries nothing
	assert.equal(await outcome(a.n.call(p, "node.invite.changed", [])), "ok");
	assert.match(String(await outcome(a.n.call(p, "node.invite.changed", [1]))), /^400/);
	assert.equal(await outcome(b.n.call(a.n.peerId, "node.invite.changed", [])), "403 not your inviting node");
	// and without the right for it nobody changes groups
	assert.equal(await outcome(b.n.call(a.n.peerId, "admin.invites.regroup", [id, p, ["readers", "writers"]])), "403");
});

test("a lost answer: with an earlier token the peer gets the last one again; at most four are kept (GR1)", async (t) => {
	const a = await start(t, nodeDir(t, 1, "classic"));
	const b = await start(t, nodeDir(t, 2, "classic"));
	const acc = await b.n.acceptInvite(inviteText(a, ["readers"], { validS: 3600 }));
	await b.n.close();
	const record = () => loadInviteRecords(a.dir)[0]!;
	const refs = () => record().redeemed[0]!.tokens.map((x) => toHex(tokenRef(x.token)));
	const conn = await client(t, tcp(a), "classic", a.n.peerId, seed(2), [acc.bundle]);
	const due = () => {
		const r = record();
		r.redeemed[0]!.until = nowS() + 900;
		saveInviteRecord(a.dir, r);
	};
	const refOf = (v: Value) => toHex(tokenRef((v as Value[][])[1]![0] as Uint8Array));
	due();
	const one = refOf(await invoke(conn, 66, [acc.ref]));
	assert.deepEqual(refs(), [toHex(acc.ref), one]);
	assert.equal(refOf(await invoke(conn, 66, [acc.ref])), one, "the same again, not 403 not due");
	assert.equal(refs().length, 2);
	// a token each second, so that they differ
	for (let i = 0; i < 3; i++) {
		await new Promise((r) => setTimeout(r, 1_050));
		due();
		await invoke(conn, 66, [new Uint8Array(Buffer.from(refs().at(-1)!, "hex"))]);
	}
	assert.equal(refs().length, 4);
	assert.ok(!refs().includes(toHex(acc.ref)));
	const old = await client(t, tcp(a), "classic", a.n.peerId, seed(2), [acc.bundle]);
	assert.equal(await may(old), "read", "the peer has others on its open connection");
	closeRpc(conn);
	closeRpc(old);
	await goneAt(await admin(t, a, "classic"), b.n.peerId);
	const alone = await client(t, tcp(a), "classic", a.n.peerId, seed(2), [acc.bundle]);
	assert.notEqual(await outcome(invokeName(alone, "read", [])), "ok", "the oldest was revoked, not forgotten");
});

test("own devices: what another one renewed goes as well, what it gave itself stays (GR1)", async (t) => {
	const [hd, ld, bd] = [nodeDir(t, 1, "classic"), nodeDir(t, 2, "classic"), nodeDir(t, 3, "classic")];
	const [h, l, b] = [await start(t, hd), await start(t, ld), await start(t, bd)];
	await acceptDevice(l.n, inviteText(h, ["readers"], { device: true }));
	const acc = await b.n.acceptInvite(inviteText(h, ["readers", "writers"], { validS: 3600 }));
	// B renews at L, for L is the only one it reaches when the token is due
	closeRpc(acc.conn);
	const adm = await admin(t, h, "classic");
	await goneAt(adm, b.n.peerId);
	const id = inviteRecordId(loadInviteRecords(hd.dir).find((r) => r.groups.length === 2)!);
	const byL = await b.n.dial(l.n.peerId, [maOf(l)]);
	assert.equal(await may(byL), "read,write");
	const ago = heldOf(b)[0]!;
	assert.equal(await renewInvites(b.n, Date.now() + 2_700_000), 0, "L looks at the end of the token itself: not due yet");
	assert.equal(heldOf(b).length, 1);
	assert.equal(toHex(tokenRef(heldOf(b)[0]!.token)), toHex(tokenRef(ago.token)));

	// L keeps such a record, and one of its own for the same peer
	const now = nowS();
	const mine = loadInviteRecords(hd.dir).find((r) => r.groups.length === 2)!;
	const [token] = mine.redeemed[0]!.tokens;
	const made = (code: number, o: Partial<InviteRecord>): InviteRecord => ({ ...mine, codeHash: new Uint8Array(32).fill(code), uses: 0, expires: now + 3600, redeemed: [{ peer: b.n.peerId.slice(), time: now, until: now + 3600, tokens: [token!] }], ...o });
	saveInviteRecord(ld.dir, made(7, { via: [h.n.peerId] }));
	saveInviteRecord(ld.dir, made(8, {}));
	assert.equal(await invokeName(adm, "admin.invites.regroup", [id, b.n.peerId, ["readers"]]), 1);
	await until(() => loadInviteDevices(hd.dir).devices[0]!.todo.length === 0, "L has heard of it");
	const left = loadInviteRecords(ld.dir).filter((r) => r.redeemed.some((d) => toHex(d.peer) === toHex(b.n.peerId))).map((r) => r.codeHash[0]);
	assert.deepEqual(left, [8], "only what it renewed for H");

	// the message waits as its own kind while L is away
	await l.n.close();
	await goneAt(adm, l.n.peerId);
	assert.equal(await invokeName(adm, "admin.invites.regroup", [id, b.n.peerId, ["writers"]]), 1);
	assert.deepEqual(loadInviteDevices(hd.dir).devices[0]!.todo.map((x) => [x.op, toHex(x.peer)]), [[DEVICE_OP_RENEWED, toHex(b.n.peerId)]]);
	// a device before 0.211 takes only one argument: it gets the message without the second
	const got: Value[][] = [];
	const before: ServiceMethod[] = [
		{
			name: "node.devices.revoke",
			id: 75,
			handler: (c) => {
				got.push(c.args);
				if (c.args.length !== 1) throw Object.assign(new Error("[peer-id]"), { callCode: 400, callMessage: "[peer-id]" });
				return 1;
			},
		},
	];
	const oldL = await client(t, tcp(h), "classic", h.n.peerId, seed(2), heldOf(l), before);
	assert.equal(await outcome(invokeName(oldL, "node.invite.renew", [])), "403 not due");
	await until(() => loadInviteDevices(hd.dir).devices[0]!.todo.length === 0, "delivered to the older one");
	assert.deepEqual(got.map((x) => x.slice(1)), [[true], []]);
});
