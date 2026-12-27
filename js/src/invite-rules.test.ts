/**
 * Rules on own devices and invitations (SPEC 2, PLANUNG IW1–IW9): what an own device renews for the
 * token of another one, whose word counts when a device is lost, how many counter-tokens a guest leaves,
 * how an invitation is closed, and that nobody becomes an own device without having asked for it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bundleValue, storePut } from "./access.ts";
import { addNodeRoot, createAdmin } from "./admin.ts";
import { addToken, revoke, tokenRef, type TokenBundle } from "./authorizer.ts";
import { loadBiscuit, tokenRevocationIds } from "./biscuit.ts";
import { lowerText, toHex, trimText } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { INVITE_MUTUAL, INVITE_VALID_S, inviteCodeHash, parseInvite } from "./invite.ts";
import { acceptInviteWith } from "./invite-accept.ts";
import { adminInviteMethods, createInvite, createInviteHook, decodeInviteRecord, encodeInviteRecord, forgetInviteRedemptions, heldFor, inviteDeviceMethods, inviteRecordId, inviteRenewMethod, inviteTokenCode, issueInviteToken, loadInviteRecords, loadInviteRoot, loseDevice, saveInviteDevices, saveInviteRecord, type InviteRecord } from "./invites.ts";
import { keyRole, ownRootOf, mayHaveKeys } from "./key-trust.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, keepForeignToken, loadHeldFrom, nodeFromConfig, type NodeSetup } from "./node.ts";
import { attenuateToken, createRoot, inspectToken, issueTokenCode, type Root } from "./roots.ts";
import { isCallError, type RpcConn } from "./rpc.ts";
import { parseTicket, ticketText } from "./ticket.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const peer = (b: number, profile: Profile = "classic") => createIdentity(seed(b), profile).peerId;
const outcome = async (f: () => unknown): Promise<string> => {
	try {
		await f();
		return "ok";
	} catch (e) {
		return isCallError(e) ? `${e.callCode} ${e.callMessage}` : String(e);
	}
};
const adminState = () => createAdmin({ peerId: peer(1), profile: "classic", level: 0 });
const nowS = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;
const NONE = "403 no redemption";

/** A node from node.json that does not run. */
async function node(t: T, b: number, profile: Profile = "classic", groups = ["chat", "files"]): Promise<NodeSetup> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-rules-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), `${toHex(seed(b))}\n`);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile, listen: [], roots: [], invite: { groups }, limits: { datalogTimeMs: 1000 }, mdns: false, local: false }));
	return nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
}
const dirOf = (n: NodeSetup) => dirname(n.path);

/** Own devices of `n`, each with an invitation root of its own that `n` trusts for its groups. */
function devices(n: NodeSetup, ...bs: number[]): Array<{ peer: Uint8Array; root: Root }> {
	const profile = n.handshake.profile;
	const out = bs.map((b) => ({ peer: peer(b, profile), root: createRoot(seed(100 + b), profile) }));
	for (const d of out) assert.ok(addNodeRoot(n, d.root.rootId, d.root.mldsa?.publicKey, { prefixes: [], groups: [...n.invite!.groups] }));
	saveInviteDevices(dirOf(n), { devices: out.map((d) => ({ peer: d.peer, rootId: d.root.rootId, lost: false, todo: [] })), gone: [] });
	return out;
}

/** `who` shows a token on `n`. */
const show = (n: NodeSetup, who: Uint8Array, b: TokenBundle) => {
	assert.equal(addToken(n.authorizer, who, b), "ok");
	storePut(n.rpc.access!.store, b);
	return tokenRef(b.token);
};
const bundleOf = (v: Value): TokenBundle => {
	const [token, seal, rootPqKey] = (v as Value[])[1] as Uint8Array[];
	return { token: token!, ...(seal ? { seal } : {}), ...(rootPqKey ? { rootPqKey } : {}) };
};
const renew = async (n: NodeSetup, who: Uint8Array, ref: Uint8Array, at = Date.now()): Promise<TokenBundle> =>
	bundleOf((await inviteRenewMethod(n, 66, { now: () => at }).handler!({ peer: who, method: "node.invite.renew", args: [ref], conn: undefined as unknown as RpcConn, node: undefined as never }, new AbortController().signal)) as Value);
const grant = (root: Root, who: Uint8Array, o: { validS?: number; ago?: number; groups?: string[]; node?: Uint8Array; via?: Uint8Array[] } = {}) =>
	issueInviteToken(root, { holder: who, groups: o.groups ?? ["chat"], validS: o.validS ?? 3600, ...(o.node ? { node: o.node } : {}), ...(o.via ? { via: o.via } : {}) }, nowS() - (o.ago ?? 0));

/** A token with a further block. */
async function addBlock(token: Uint8Array, root: Root, code: string): Promise<Uint8Array> {
	const b = await loadBiscuit();
	const block = b.Biscuit.block_builder();
	block.addCode(code);
	return b.Biscuit.fromBytes(token, b.PublicKey.fromBytes(root.ed25519Public, b.SignatureAlgorithm.Ed25519)).appendBlock(block).toBytes();
}

for (const profile of ["classic", "pq"] as const) {
	test(`${profile}: an own device renews for another one only what that one gave, and for as long (IW1)`, async (t) => {
		const l = await node(t, 1, profile);
		const [h] = devices(l, 2);
		const b = peer(9, profile);

		// an hour stays an hour, and it is due in its last third
		const early = show(l, b, await grant(h!.root, b, { ago: 600 }));
		assert.equal(await outcome(() => renew(l, b, early)), "403 not due");
		const due = show(l, b, await grant(h!.root, b, { ago: 2700 }));
		const got = await renew(l, b, due);
		const [r, ...more] = loadInviteRecords(dirOf(l));
		assert.deepEqual([r!.groups, r!.validS, r!.anywhere, r!.uses, r!.via!.map(toHex), more.length], [["chat"], 3600, true, 0, [toHex(h!.peer)], 0]);
		assert.ok(r!.redeemed[0]!.until <= nowS() + 3600);
		// the same question again: the same token, no new record
		assert.deepEqual(tokenRef((await renew(l, b, due)).token), tokenRef(got.token));
		assert.equal(loadInviteRecords(dirOf(l)).length, 1);

		// one that has run out while it was in the list (a peer stays admitted), or holds only at the other device
		assert.equal(await outcome(() => renew(l, b, early, Date.now() + 2 * DAY * 1000)), NONE);
		assert.equal(await outcome(async () => renew(l, b, show(l, b, await grant(h!.root, b, { ago: 2700, node: h!.peer })))), NONE);
		// a further block narrows the token down, and so does another check: a new one would be wider
		const narrow = await grant(h!.root, b, { ago: 2700, groups: ["files"] });
		const only = { ...narrow, token: await attenuateToken(narrow.token, h!.root.rootId, { only: ["echo"] }) };
		assert.equal(await outcome(() => renew(l, b, show(l, b, only))), NONE);
		// also one that forbids nothing here
		const holds = { ...narrow, token: await addBlock(narrow.token, h!.root, "check if peer($p);") };
		assert.equal(await outcome(() => renew(l, b, show(l, b, holds))), NONE);
		const code = inviteTokenCode({ holder: b, groups: ["chat"], validS: 3600 }, nowS() - 2700);
		const by = (text: string) => {
			l.authorizer.peers.clear(); // not the limit of 8 tokens per peer
			return outcome(async () => renew(l, b, show(l, b, await issueTokenCode(h!.root, text))));
		};
		assert.equal(await by(`${code}\ncheck if peer($p);`), NONE);
		// the same check with another condition or a second way is another check, too
		const start = new Date(Date.now() - 3_600_000).toISOString().replace(/\.\d+Z/, "Z");
		assert.equal(await by(code.replace(/;$/, `, $t > ${start};`)), NONE);
		assert.equal(await by(code.replace(/;$/, " or peer($p);")), NONE);
		// one from before 0.162 does not say how long it was for
		assert.equal(await by(code.replace(/valid_s\(\d+\);\n/, "")), NONE);
		assert.equal(await by(code.replace("valid_s(3600)", `valid_s(${INVITE_VALID_S.max + 1})`)), NONE);
		// a group that node.json here no longer names
		l.invite!.groups = ["files"];
		assert.equal(await by(code), NONE);
		assert.equal(loadInviteRecords(dirOf(l)).length, 1);
	});
}

test("what was renewed for a lost device goes with it, also over several devices (IW1)", async (t) => {
	const l = await node(t, 1);
	const [h, m] = devices(l, 2, 3);
	const [guest, other] = [peer(9), peer(10)];
	// H gave the guest its token, M renewed it, now L does
	const direct = await renew(l, guest, show(l, guest, await grant(h!.root, guest, { ago: 2700 })));
	const chained = await renew(l, other, show(l, other, await grant(m!.root, other, { ago: 2700, via: [h!.peer] })));
	assert.deepEqual(loadInviteRecords(dirOf(l)).map((r) => r.via!.length).sort(), [1, 2]);
	// a device this node does not know, or has already lost: it would not hear of the loss
	assert.equal(await outcome(async () => renew(l, guest, show(l, guest, await grant(m!.root, guest, { ago: 2700, via: [peer(77)] })))), NONE);
	// itself it may be named: the token has come back to where it was given
	assert.ok(await renew(l, guest, show(l, guest, await grant(m!.root, guest, { ago: 2700, groups: ["files"], via: [l.identity.peerId] }))));
	for (const [who, b] of [[guest, direct], [other, chained]] as const) addToken(l.authorizer, who, b);
	assert.equal(await loseDevice(l, h!.peer, true), 2);
	assert.deepEqual(loadInviteRecords(dirOf(l)).map((r) => r.via!.map(toHex)), [[toHex(m!.peer)]]);
	for (const [who, b] of [[guest, direct], [other, chained]] as const) assert.equal(addToken(l.authorizer, who, b), "revoked");
	// nobody can say which of them the thief made: he has the root of H
	const thief = peer(66);
	assert.equal(addToken(l.authorizer, thief, await grant(h!.root, thief)), "root");
});

test("a renewed token names every device it rests on, also if there is one that names fewer (IW1)", async (t) => {
	const l = await node(t, 1);
	const [h, m] = devices(l, 2, 3);
	const guest = peer(9);
	const first = await renew(l, guest, show(l, guest, await grant(m!.root, guest, { ago: 2700 })));
	const second = await renew(l, guest, show(l, guest, await grant(m!.root, guest, { ago: 2700, via: [h!.peer] })));
	// the next one, from the record, names them, too
	const later = Date.now() + 2_700_000;
	const third = await renew(l, guest, tokenRef(second.token), later);
	assert.notDeepEqual(third.token, second.token);
	const code = (await inspectToken(third.token, l.inviteRoot!.rootId)).blocks[0]!.code;
	assert.deepEqual([...code.matchAll(/via\(hex:(\w+)\)/g)].map((x) => x[1]), [m!.peer, h!.peer].map(toHex));
	await loseDevice(l, h!.peer, true);
	assert.equal(addToken(l.authorizer, guest, third), "revoked");
	assert.notEqual(addToken(l.authorizer, guest, first), "revoked");
	assert.equal(addToken(l.authorizer, guest, second), "revoked");
});

test("what is lost or revoked while a token is being renewed for it leaves none (IW1)", async (t) => {
	for (const what of ["lost", "revoked"] as const) {
		const l = await node(t, 1);
		const [h] = devices(l, 2);
		const guest = peer(9);
		const old = await grant(h!.root, guest, { ago: 2700 });
		const ref = show(l, guest, old);
		const root = l.inviteRoot!;
		// this happens when the new token is being signed
		const between = () => {
			if (what === "lost") saveInviteDevices(dirOf(l), { devices: [{ peer: h!.peer, rootId: h!.root.rootId, lost: true, todo: [] }], gone: [] });
			else revoke(l.authorizer, tokenRevocationIds(old.token));
			return root.seed;
		};
		l.inviteRoot = Object.defineProperty({ ...root }, "seed", { get: between });
		assert.equal(await outcome(() => renew(l, guest, ref)), NONE, what);
		assert.equal(loadInviteRecords(dirOf(l)).length, 0, what);
	}
});

test("a caller gets at most 8 different renewals per own device (IW1)", async (t) => {
	const groups = Array.from({ length: 9 }, (_, i) => `g${i}`);
	const l = await node(t, 1, "classic", groups);
	const [h] = devices(l, 2);
	const b = peer(9);
	for (const [i, g] of groups.entries()) {
		const ref = show(l, b, await grant(h!.root, b, { ago: 2700, groups: [g] }));
		assert.equal(await outcome(() => renew(l, b, ref)), i < 8 ? "ok" : NONE);
		l.authorizer.peers.clear(); // not the limit of 8 tokens per peer
	}
});

test("a report about a device counts only for who invited (IW2)", async (t) => {
	const b = await node(t, 1);
	const [inviter, tablet, victim] = [peer(2), peer(3), peer(4)];
	const root = createRoot(seed(102), "classic");
	// the inviting node names a stranger as its device, too
	const ref = keepForeignToken(b, root.rootId, await grant(root, b.identity.peerId), { peer: inviter, at: 1, devices: [tablet, victim] });
	const give = async (who: Uint8Array) => {
		const { record } = createInvite(dirOf(b), b.invite, b.identity.peerId, "test", [parseMultiaddr("/ip4/127.0.0.1/tcp/1")], { groups: ["chat"] }, nowS());
		record.uses = 0;
		record.redeemed.push({ peer: who, time: nowS(), until: nowS() + DAY, tokens: [await grant(b.inviteRoot!, who)] });
		saveInviteRecord(dirOf(b), record);
		show(b, who, record.redeemed[0]!.tokens[0]!);
	};
	for (const who of [inviter, victim]) await give(who);
	const gone = (by: Uint8Array, who: Uint8Array) => outcome(() => inviteDeviceMethods(b).find((m) => m.name === "node.invite.gone")!.handler!({ peer: by, method: "node.invite.gone", args: [who], conn: undefined as unknown as RpcConn, node: undefined as never }, new AbortController().signal));
	const has = (who: Uint8Array) => loadInviteRecords(dirOf(b)).some((r) => r.redeemed.some((x) => toHex(x.peer) === toHex(who)));
	const trust = { setup: b, ownRoot: ownRootOf(b), named: new Set<string>(), calls: () => [] };

	assert.equal(await gone(inviter, victim), "ok");
	assert.deepEqual(loadHeldFrom(heldDir(b.path), ref)!.lost!.map(toHex), [toHex(victim)]);
	assert.ok(has(victim), "the stranger keeps what it got here");
	assert.ok(mayHaveKeys(trust, victim));
	const refused = "403 not a device of your inviting node";
	assert.equal(await gone(peer(5), inviter), refused);
	// a device about itself, or about somebody it has nothing to do with
	assert.equal(await gone(inviter, inviter), refused);
	assert.equal(await gone(inviter, peer(6)), refused);
	assert.equal(loadHeldFrom(heldDir(b.path), ref)!.lost!.length, 1);
	// who invited named the tablet itself: its word counts about it
	assert.equal(await gone(tablet, inviter), "ok");
	assert.equal(has(inviter), false);
	assert.equal(mayHaveKeys(trust, inviter), false);
	assert.equal(keyRole(trust).role, "leads");
});

test("one counter-token per redemption, and only for who gave it (IW3)", async (t) => {
	const a = await node(t, 1);
	const hook = createInviteHook(a);
	const b = peer(9);
	const root = createRoot(seed(109), "classic");
	const code = (o: object = {}) => parseInvite(createInvite(dirOf(a), a.invite, a.identity.peerId, "test", [parseMultiaddr("/ip4/127.0.0.1/tcp/1")], { groups: ["chat"], mutual: true, confirm: false, ...o }, nowS()).text).code;
	const redeem = async (c: Uint8Array, token: TokenBundle, who = b) => hook({ peer: who, from: "192.0.2.1", args: [c, [root.rootId, bundleValue(token)]], signal: new AbortController().signal });
	const own = await grant(root, a.identity.peerId, { validS: DAY, groups: ["old"] });
	a.held.push(own);
	const c = code();
	const back = await Promise.all(Array.from({ length: 10 }, (_, i) => grant(root, a.identity.peerId, { validS: 3600 + i })));
	for (const x of back) await redeem(c, x);
	const refs = (who: Uint8Array) => heldFor(a, who).map((x) => toHex(tokenRef(x.token)));
	assert.deepEqual(refs(b), [back[9]!, own].map((x) => toHex(tokenRef(x.token))), "the last one took the place of the others");
	assert.deepEqual(refs(peer(8)), [toHex(tokenRef(own.token))], "nobody else sees it");
	assert.equal(loadHeldFrom(heldDir(a.path), tokenRef(back[9]!.token))!.back, inviteRecordId(loadInviteRecords(dirOf(a))[0]!));
	assert.equal(a.keyTodo.guest, false);
	assert.deepEqual([...(a.rpc.access!.known ?? [])], [], "who gives one is no inviting node");
	// with another invitation another one; and one that was there before stays as it was
	await redeem(code(), back[0]!);
	assert.equal(refs(b).length, 3);
	const mine = keepForeignToken(a, root.rootId, back[1]!, { peer: peer(7), at: 1, key: true });
	await redeem(code(), back[1]!);
	assert.deepEqual(loadHeldFrom(heldDir(a.path), mine), { peer: peer(7), at: 1, key: true });
});

test("closing keeps the tokens, revoking closes, too; an own device has one use (IW4)", async (t) => {
	const a = await node(t, 1);
	const hook = createInviteHook(a);
	const ms = adminInviteMethods(a, adminState());
	const admin = (name: string, args: Value[]) => outcome(() => ms.find((m) => m.name === name)!.handler!({ peer: undefined, method: name, args, conn: undefined as unknown as RpcConn, node: undefined as never }, new AbortController().signal));
	const make = (o: object) => createInvite(dirOf(a), a.invite, a.identity.peerId, "test", [parseMultiaddr("/ip4/127.0.0.1/tcp/1")], { groups: ["chat"], confirm: false, ...o }, nowS());
	const redeem = (text: string, who: number) => outcome(() => hook({ peer: peer(who), from: "192.0.2.1", args: [parseInvite(text).code], signal: new AbortController().signal }));

	const x = make({ uses: 5 });
	assert.equal(await redeem(x.text, 8), "ok");
	assert.equal(await admin("admin.invites.close", [inviteRecordId(x.record)]), "ok");
	assert.equal(await redeem(x.text, 9), "403 invite");
	assert.equal(await redeem(x.text, 8), "ok", "who has redeemed it gets its token again");
	assert.equal(await admin("admin.invites.remove", [inviteRecordId(x.record)]), "400 redeemed: close or revoke it instead");
	for (const [id, error] of [["0000000000000000", "404 unknown invitation"], ["x", "400 id must be 16 lowercase hex characters"]] as const) assert.equal(await admin("admin.invites.close", [id]), error);
	const unused = make({});
	assert.equal(await admin("admin.invites.close", [inviteRecordId(unused.record)]), "ok");
	assert.equal(loadInviteRecords(dirOf(a)).length, 1, "nothing is left of one that nobody has redeemed");

	// a guest that was revoked comes back with a new key pair: not with the same code
	const y = make({ uses: 5 });
	for (const who of [10, 11]) assert.equal(await redeem(y.text, who), "ok");
	assert.equal(await admin("admin.invites.revoke", [inviteRecordId(y.record), peer(10)]), "ok");
	assert.equal(await redeem(y.text, 12), "403 invite");
	assert.deepEqual(loadInviteRecords(dirOf(a)).find((r) => inviteRecordId(r) === inviteRecordId(y.record))!.redeemed.map((r) => toHex(r.peer)), [toHex(peer(11))]);
	const z = make({ uses: 5 });
	assert.equal(await redeem(z.text, 13), "ok");
	assert.deepEqual(await forgetInviteRedemptions(a, peer(13)), [1, 1]);
	assert.equal(await redeem(z.text, 14), "403 invite");
	// also if nobody has redeemed it yet
	const w = make({ uses: 5 });
	assert.equal(await admin("admin.invites.revoke", [inviteRecordId(w.record)]), "ok");
	assert.equal(await redeem(w.text, 15), "403 invite");

	assert.equal(await outcome(() => make({ device: true, uses: 2 })), "400 args[0].uses: 1 for an own device");
});

test("a redemption that runs does not open a closed invitation again (IW4)", async (t) => {
	const a = await node(t, 1);
	const hook = createInviteHook(a);
	const ms = adminInviteMethods(a, adminState());
	const { record, text } = createInvite(dirOf(a), a.invite, a.identity.peerId, "test", [parseMultiaddr("/ip4/127.0.0.1/tcp/1")], { groups: ["chat"], uses: 9, confirm: false }, nowS());
	const args = [parseInvite(text).code];
	await Promise.all([
		...[8, 9].map((b) => hook({ peer: peer(b), from: "192.0.2.1", args, signal: new AbortController().signal })),
		ms.find((m) => m.name === "admin.invites.close")!.handler!({ peer: undefined, method: "", args: [inviteRecordId(record)], conn: undefined as unknown as RpcConn, node: undefined as never }, new AbortController().signal),
	]);
	const [r] = loadInviteRecords(dirOf(a));
	assert.deepEqual([r!.uses, r!.redeemed.length], [0, 2]);
});

test("nobody becomes an own device without having asked for it (IW5)", async (t) => {
	const b = await node(t, 1);
	const a = await node(t, 2);
	const text = (o: object) => createInvite(dirOf(a), a.invite, a.identity.peerId, "test", [parseMultiaddr("/ip4/127.0.0.1/tcp/1")], { groups: ["chat"], ...o }, nowS()).text;
	let dialed = 0;
	const dial = async () => {
		dialed++;
		throw new Error("gone");
	};
	assert.equal(await outcome(() => acceptInviteWith({ dial, setup: b }, text({ device: true }))), "400 an invitation for an own device: accept it only with device");
	assert.equal(await outcome(() => acceptInviteWith({ dial, setup: b }, text({}), { device: true })), "400 not an invitation for an own device");
	assert.equal(dialed, 0);
	assert.equal(await outcome(() => acceptInviteWith({ dial, setup: b }, text({ device: true }), { device: true })), "503 inviting node unreachable");
	const accept = adminInviteMethods(b, adminState(), undefined, dial).find((m) => m.name === "admin.invites.accept")!;
	const call = (...args: Value[]) => outcome(() => accept.handler!({ peer: undefined, method: "", args, conn: undefined as unknown as RpcConn, node: undefined as never }, new AbortController().signal));
	assert.equal(await call(text({ device: true })), "400 an invitation for an own device: accept it only with device");
	assert.equal(await call(text({ device: true }), null, true), "503 inviting node unreachable");
	assert.equal(await call(text({}), null, 1), "400 device must be bool");
	assert.equal(await call(text({}), null, false, 1), "400 follow must be bool");
	assert.deepEqual(loadInviteRecords(dirOf(b)), [], "no counter-token for a node that cannot be reached");
});

test("groups that node.json no longer names are given to nobody (IW6)", async (t) => {
	const a = await node(t, 1);
	const { text } = createInvite(dirOf(a), a.invite, a.identity.peerId, "test", [parseMultiaddr("/ip4/127.0.0.1/tcp/1")], { groups: ["chat", "files"], uses: 3, validS: 3600, confirm: false }, nowS());
	const redeem = (who: number) => createInviteHook(a)({ peer: peer(who), from: "192.0.2.1", args: [parseInvite(text).code], signal: new AbortController().signal });
	await redeem(8);
	a.invite!.groups = ["files"];
	const got = bundleOf((await redeem(9)).value);
	const root = loadInviteRoot(dirOf(a), "classic").rootId;
	const code = async (b: TokenBundle) => (await inspectToken(b.token, root)).blocks[0]!.code;
	assert.ok(!(await code(got)).includes('"chat"') && (await code(got)).includes('"files"'));
	const first = loadInviteRecords(dirOf(a))[0]!.redeemed[0]!.tokens[0]!;
	const renewed = await renew(a, peer(8), tokenRef(first.token), Date.now() + 3_000_000);
	assert.ok(!(await code(renewed)).includes('"chat"'));
	a.invite!.groups = ["other"];
	assert.equal(await outcome(() => redeem(10)), "403 invite");
	assert.equal(await outcome(() => renew(a, peer(8), tokenRef(renewed.token), Date.now() + 6_000_000)), NONE);
	assert.equal(loadInviteRecords(dirOf(a))[0]!.uses, 1, "a refusal uses up nothing");
});

test("records name the devices they were renewed for, at most 16 (IW1)", () => {
	const r: InviteRecord = { codeHash: inviteCodeHash(new Uint8Array(16)), groups: ["chat"], uses: 0, expires: 1, validS: INVITE_VALID_S.default, flags: INVITE_MUTUAL, anywhere: true, created: 1, label: null, net: null, redeemed: [], via: [peer(1), peer(2, "pq")] };
	assert.deepEqual(decodeInviteRecord(encodeInviteRecord(r)), r);
	for (const via of [[], Array.from({ length: 17 }, () => peer(1)), [new Uint8Array(3)]]) assert.throws(() => decodeInviteRecord(encodeInviteRecord({ ...r, via })));
});

test("only spaces, tabs and line ends around a text, only A to Z in capitals (IW8)", () => {
	const text = ticketText({ peerId: peer(1), addrs: [] });
	assert.deepEqual(parseTicket(` \t\r\n${text.toUpperCase()}\n `).peerId, peer(1));
	for (const c of ["\u00a0", "\u2028", "\ufeff", "\u000b", "\u000c"]) assert.throws(() => parseTicket(text + c), JSON.stringify(c));
	// the Kelvin sign is a k in small letters
	assert.equal(lowerText("\u212aA"), "\u212aa");
	assert.equal(trimText("\u00a0a "), "\u00a0a");
});
