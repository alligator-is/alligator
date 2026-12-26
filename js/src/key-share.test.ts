// The handover of a new network key between running nodes (SPEC 2.6, PLANUNG GS13): who gets it,
// whose renewals count, and what an attacker does not get. Same cases in go/key_share_test.go and
// rust/tests/key_share.rs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { revoke } from "./authorizer.ts";
import { CODE } from "./callstate.ts";
import { KIND } from "./manifest.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config-load.ts";
import { toHex } from "./bytes.ts";
import { FEATURE_KEY_SYNC, FEATURE_RENEWED } from "./hello.ts";
import { createIdentity, type Identity, peerIdText } from "./identity.ts";
import { refreshKnownPeers, saveInviteDevices } from "./invites.ts";
import { createKeyShare, KEY_SYNC, KEY_SYNC_ID, KEY_SYNC_PER_MINUTE, keySweep, learnKeys, meetKeys, renewalFeatures, syncKeys } from "./key-share.ts";
import { saveKeyTodo } from "./key-todo.ts";
import { followsInviter, keyRole, type KeyTrust, mayHaveKeys, offeredRenewals, ownRootOf, trustsRenewal } from "./key-trust.ts";
import { nodeFromConfig, saveHeld, saveHeldFrom, saveHeldRoot } from "./node.ts";
import { createKeyRing, isExcluded, type KeyRing, loadKeyRing, makeRenewal, MAX_RENEWAL_PATH, RENEWAL_SPREAD_MS, type RenewalChange, type RenewalEntry, renewalEntryValue, renewalId, renewalMark, type RenewalSigner, RENEWALS_FILE, ringAt, saveKeyRing, takeRenewal } from "./renewals.ts";
import { createRoot, inspectToken, issueToken, issueTokenCode, type Root, rootIdText } from "./roots.ts";
import { sendFrame } from "./rpc-calls.ts";
import { closeRpc, createService, isCallError, openStreamName, type RpcConn, serveRpc, streamCloseSend, streamRecv, streamResult, streamSend } from "./rpc.ts";
import { nodeConns, nodeDial, type RunningNode, runNode } from "./run.ts";
import type { SecureConn } from "./secure.ts";
import { tokenRef, tokenRefsOf, type TokenBundle } from "./token.ts";
import { connectHello } from "./transport.ts";
import { parseMultiaddr } from "./multiaddr.ts";

const DAY = 86_400_000;
const seed = (b: number) => new Uint8Array(32).fill(b);
const id = (b: number): Identity => createIdentity(seed(b), "classic");
const root = createRoot(seed(90), "classic");
const other = createRoot(seed(91), "classic");

type Extra = { [key: string]: unknown };
/** The folder of a node with the key `one`; without `roots` in `extra` it trusts the root `root`. */
function folder(t: TestContext, b: number, extra: Extra = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-share-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), `${toHex(seed(b))}\n`);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], roots: [rootIdText(root.rootId)], mdns: false, local: false, ...extra }));
	return dir;
}

const grant = (r: Root, b: number, rights: string[], expires: Date) => issueToken(r, { holder: id(b).peerId, rights, expires });
const hour = (n: number) => new Date(Date.now() + n * 3_600_000);

async function hold(dir: string, b: TokenBundle): Promise<void> {
	mkdirSync(join(dir, "held"), { recursive: true });
	saveHeld(join(dir, "held"), b);
}

/** A ring renewed once more; the key and the signer as given. */
function renewed(from: KeyRing, key: string, signer: RenewalSigner, c: RenewalChange = {}, now = Date.now()): KeyRing {
	const r: KeyRing = { start: from.start, renewals: [...from.renewals], keys: new Map(from.keys), left: [...from.left] };
	assert.equal(takeRenewal(r, makeRenewal(r, signer, now, c, key).entry, [key], now, () => true), "ok");
	return r;
}
const one = () => createKeyRing("one");
const put = (dir: string, r: KeyRing) => saveKeyRing(join(dir, RENEWALS_FILE), r);
const ringOf = (dir: string) => loadKeyRing(join(dir, RENEWALS_FILE), "one");
/** The keys the file of a node names, newest first. */
const keysOf = (dir: string) => ringAt(ringOf(dir), Date.now()).accept;

async function until(what: string, ok: () => boolean): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (ok()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail(`not reached: ${what}`);
}
/** Long enough for a comparison that must not hand over anything. */
const quiet = () => new Promise((r) => setTimeout(r, 300));

async function start(t: TestContext, dir: string, now?: () => number): Promise<RunningNode> {
	const n = await runNode(join(dir, "node.json"), { keyTickMs: 20, ...(now ? { now } : {}) });
	t.after(() => n.close());
	return n;
}
function dial(from: RunningNode, to: RunningNode): Promise<RpcConn> {
	const [host, port] = to.addresses[0]!.split(":");
	return nodeDial(from, to.peerId, [parseMultiaddr(`/ip4/${host}/tcp/${port}`)]);
}

/** Calls the method by hand: what comes back first, and the items after `send`. */
async function ask(c: RpcConn, ids: Uint8Array[], send: Value[] = []): Promise<{ want: Value | undefined; items: Value[] }> {
	const st = await openStreamName(c, KEY_SYNC, [ids]);
	const first = await streamRecv(st);
	if (first.done) return { want: undefined, items: [(await streamResult(st)) ?? null].filter((x) => x !== null) };
	for (const x of send) await streamSend(st, x);
	streamCloseSend(st);
	const items: Value[] = [];
	for (;;) {
		const r = await streamRecv(st);
		if (r.done) break;
		items.push(r.value);
	}
	await streamResult(st);
	return { want: first.value, items };
}
const refused = (code: number) => (e: unknown) => isCallError(e, code);

test("a new key reaches everybody over open connections, also from a server to its client", async (t) => {
	const [s, c, d] = [folder(t, 1), folder(t, 2), folder(t, 3)];
	for (const [dir, b] of [[c, 2], [d, 3]] as const) await hold(dir, await grant(root, b, ["echo"], hour(1)));
	const [server, client, second] = [await start(t, s), await start(t, c), await start(t, d)];
	await dial(client, server);
	await dial(second, server);
	put(s, renewed(one(), "two", { root }));
	await until("both have it", () => existsSync(join(c, RENEWALS_FILE)) && existsSync(join(d, RENEWALS_FILE)));
	for (const dir of [c, d]) assert.deepEqual(keysOf(dir), ["two", "one"]);
	// and the next one, which excludes the second: it is cut off and hears nothing more
	put(s, renewed(ringOf(s), "three", { root }, { out: [id(3).peerId] }));
	await until("the first has it", () => keysOf(c)[0] === "three");
	await until("the second is gone", () => nodeConns(server, id(3).peerId).length === 0);
	assert.deepEqual(keysOf(d), ["two", "one"]);
	assert.ok(isExcluded(ringOf(c), id(3).peerId));
	await assert.rejects(dial(second, server));
});

test("a device that was away for 80 days after the switch comes back with its old key", async (t) => {
	const [s, c] = [folder(t, 1), folder(t, 2)];
	const at = Date.now() - RENEWAL_SPREAD_MS - 80 * DAY;
	put(s, renewed(one(), "two", { root }, {}, at));
	await hold(c, await grant(root, 2, ["echo"], hour(1)));
	const [server, client] = [await start(t, s), await start(t, c)];
	await dial(client, server);
	await until("it has the new key", () => existsSync(join(c, RENEWALS_FILE)));
	assert.equal(ringAt(ringOf(c), Date.now()).active, "two");
});

test("whoever shows no valid token gets no key: none, expired, revoked over an open connection", async (t) => {
	const s = folder(t, 1, { mode: "open" });
	let shift = 0;
	const server = await start(t, s, () => Date.now() + shift);
	const dirs = [2, 3, 4].map((b) => folder(t, b));
	const revoked = await grant(root, 3, ["echo"], hour(1));
	await hold(dirs[1]!, revoked);
	await hold(dirs[2]!, await grant(root, 4, ["echo"], hour(1)));
	const nodes = [];
	for (const d of dirs) nodes.push(await start(t, d));
	const conns = [];
	for (const n of nodes) conns.push(await dial(n, server));
	// the token of the second is revoked, that of the third runs out; the connections stay open
	revoke(nodeConns(server, id(3).peerId)[0]!.access!.authorizer, [(await inspectToken(revoked.token, root.rootId)).blocks[0]!.revocationId]);
	shift = 2 * 3_600_000;
	put(s, renewed(one(), "two", { root }, {}, Date.now() + shift));
	await until("the server has it", () => keysOf(s).length === 2);
	await quiet();
	for (const [i, c] of conns.entries()) {
		assert.equal(c.closed, false);
		await assert.rejects(ask(c, []), refused(CODE.forbidden), `node ${i}`);
		// also if it says that it has something the server does not know
		await assert.rejects(ask(c, [new Uint8Array(16)]), refused(CODE.forbidden), `node ${i}`);
		assert.equal(existsSync(join(dirs[i]!, RENEWALS_FILE)), false);
	}
});

test("a token only for one port forwarding is a valid one too", async (t) => {
	const s = folder(t, 1, { forward: { ssh: "127.0.0.1:22" } });
	const c = folder(t, 2);
	put(s, renewed(one(), "two", { root }));
	const only = 'right("node.forward.open"); check if method("node.forward.open"), arg(0, "ssh");';
	await hold(c, await issueTokenCode(root, `holder(hex:${toHex(id(2).peerId)}); ${only} check if time($t), $t < ${hour(1).toISOString().slice(0, 19)}Z;`));
	const [server, client] = [await start(t, s), await start(t, c)];
	await dial(client, server);
	await until("it has the new key", () => existsSync(join(c, RENEWALS_FILE)));
});

test("a renewal without the right to it is refused, with a token for it accepted and passed on", async (t) => {
	const s = folder(t, 1);
	const c = folder(t, 2, { peers: { server: peerIdText(id(1).peerId) } });
	const d = folder(t, 3);
	await hold(c, await grant(root, 2, ["echo"], hour(1)));
	await hold(d, await grant(root, 3, ["echo"], hour(1)));
	const [server, client, third] = [await start(t, s), await start(t, c), await start(t, d)];
	const conn = await dial(client, server);
	await dial(third, server);
	const signers: Array<[string, RenewalSigner]> = [
		["an unknown root", { root: other }],
		["a peer without a token", { identity: id(2) }],
		["a token without the right", { identity: id(2), token: await grant(root, 2, ["echo"], hour(1)) }],
		["the token of another peer", { identity: id(2), token: await grant(root, 4, ["node.key.renew"], hour(1)) }],
		["a token of an unknown root", { identity: id(2), token: await grant(other, 2, ["node.key.renew"], hour(1)) }],
		["an expired token", { identity: id(2), token: await grant(root, 2, ["node.key.renew"], hour(-1)) }],
	];
	for (const [what, signer] of signers) {
		const { entry } = makeRenewal(one(), signer, Date.now(), {}, "evil");
		const r = await ask(conn, [renewalId(entry.note)], [[renewalEntryValue(entry), ["evil"], []]]);
		assert.deepEqual([(r.want as Value[]).length, r.items.length], [1, 0], what);
		assert.equal(existsSync(join(s, RENEWALS_FILE)), false, what);
	}
	// the right one, but the token next to it is another one or missing: the signature covers it
	const mine = { identity: id(2), token: await grant(root, 2, ["node.key.renew"], hour(1)) };
	const { entry } = makeRenewal(one(), mine, Date.now(), {}, "two");
	const swapped = { note: entry.note, token: await grant(root, 2, ["node.key.renew"], hour(2)) };
	for (const e of [swapped, { note: entry.note }]) await assert.rejects(ask(conn, [renewalId(e.note)], [[renewalEntryValue(e), ["two"], []]]), refused(CODE.badRequest));
	assert.equal(existsSync(join(s, RENEWALS_FILE)), false);
	// the right, and the server is named in the settings of the client: it gets the key from there
	put(c, renewed(one(), "two", { identity: id(2), token: await grant(root, 2, ["node.key.renew"], hour(1)) }));
	await until("the third has it, from the server", () => existsSync(join(d, RENEWALS_FILE)));
	assert.deepEqual(keysOf(d), ["two", "one"]);
});

test("a client hands its key only to a server its settings name", async (t) => {
	const [s, c] = [folder(t, 1), folder(t, 2)];
	await hold(c, await grant(root, 2, ["echo"], hour(1)));
	put(c, renewed(one(), "two", { root }));
	const [server, client] = [await start(t, s), await start(t, c)];
	await dial(client, server);
	await quiet();
	assert.equal(existsSync(join(s, RENEWALS_FILE)), false);
});

test("a changed renewal, a wrong or missing key, another network and a flood of calls", async (t) => {
	const [s, c] = [folder(t, 1), folder(t, 2)];
	await hold(c, await grant(root, 2, ["echo"], hour(1)));
	const [server, client] = [await start(t, s), await start(t, c)];
	const conn = await dial(client, server);
	const { entry } = makeRenewal(one(), { root }, Date.now(), {}, "two");
	const ids = [renewalId(entry.note)];
	const changed = { ...entry, note: entry.note.map((x, i) => (i === entry.note.length - 1 ? x ^ 1 : x)) };
	await assert.rejects(ask(conn, ids, [[renewalEntryValue(changed), ["two"], []]]), refused(CODE.badRequest));
	await assert.rejects(ask(conn, ids, [["nothing"]]), refused(CODE.badRequest));
	// more than the callee has asked for
	await assert.rejects(ask(conn, ids, [[renewalEntryValue(entry), [], []], [renewalEntryValue(entry), [], []]]), refused(CODE.badRequest));
	// a key longer than node.json allows
	await assert.rejects(ask(conn, ids, [[renewalEntryValue(entry), ["x".repeat(257)], []]]), refused(CODE.badRequest));
	const empty = makeRenewal(one(), { root }, Date.now(), {}, "").entry;
	await assert.rejects(ask(conn, [renewalId(empty.note)], [[renewalEntryValue(empty), [""], []]]), refused(CODE.badRequest));
	for (const keys of [[], ["three"]]) assert.deepEqual((await ask(conn, ids, [[renewalEntryValue(entry), keys, []]])).items, []);
	const foreign = makeRenewal(createKeyRing("their key"), { root }, Date.now(), {}, "theirs").entry;
	assert.deepEqual((await ask(conn, [renewalId(foreign.note)], [[renewalEntryValue(foreign), ["theirs"], []]])).items, []);
	const future = makeRenewal(one(), { root }, Date.now() + DAY, {}, "two").entry;
	assert.deepEqual((await ask(conn, [renewalId(future.note)], [[renewalEntryValue(future), ["two"], []]])).items, []);
	assert.equal(existsSync(join(s, RENEWALS_FILE)), false);
	await assert.rejects(ask(conn, [new Uint8Array(15)]), refused(CODE.badRequest));
	for (let i = 0; i < KEY_SYNC_PER_MINUTE; i++) await ask(conn, []).catch(() => {});
	await assert.rejects(ask(conn, []), refused(CODE.tooMany));
	assert.equal(server.addresses.length, 1);
});

test("both halves of a split network have renewed: afterwards both have the same", async (t) => {
	const names = (b: number) => ({ peers: { other: peerIdText(id(b).peerId) } });
	const [a, b] = [folder(t, 1, names(2)), folder(t, 2, names(1))];
	await hold(b, await grant(root, 2, ["echo"], hour(1)));
	put(a, renewed(one(), "two", { root }, { out: [id(8).peerId] }, Date.now() - 5000));
	put(b, renewed(one(), "three", { root }, { out: [id(9).peerId] }, Date.now() - 3000));
	const [server, client] = [await start(t, a), await start(t, b)];
	await dial(client, server);
	await until("both have both", () => ringOf(a).renewals.length === 2 && ringOf(b).renewals.length === 2);
	for (const dir of [a, b]) {
		assert.deepEqual(keysOf(dir), ["three", "two", "one"]);
		assert.ok(isExcluded(ringOf(dir), id(8).peerId) && isExcluded(ringOf(dir), id(9).peerId));
	}
});

/** The rules of a node that is not running. */
async function trustOf(dir: string): Promise<KeyTrust> {
	const setup = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	return { setup, ownRoot: ownRootOf(setup), named: new Set(), calls: () => [] };
}
/** Does the node accept a renewal of `signer` that `from` brings? */
function takes(k: KeyTrust, signer: RenewalSigner, from?: number, c: RenewalChange = {}): boolean {
	const { entry } = makeRenewal(one(), signer, Date.now(), c, "two");
	return takeRenewal(one(), entry, ["two"], Date.now(), (x, e) => trustsRenewal(k, from === undefined ? undefined : id(from).peerId, x, e)) === "ok";
}
const deviceRoot = (b: number): RenewalSigner => ({ root: createRoot(seed(b + 100), "classic") });
const device = (b: number, lost: boolean) => ({ peer: id(b).peerId, rootId: createRoot(seed(b + 100), "classic").rootId, lost, todo: [] });
function withDevices(dir: string, ...devices: ReturnType<typeof device>[]): string {
	mkdirSync(join(dir, "invites"), { recursive: true });
	saveInviteDevices(dir, { devices, gone: [] });
	return dir;
}

test("own devices and a lost one: whose renewal counts, who gets the key", async (t) => {
	const k = await trustOf(withDevices(folder(t, 1, { roots: [], invite: { groups: ["family"] } }), device(2, false), device(3, true)));
	assert.equal(takes(k, { identity: id(1) }, 9), true, "itself");
	assert.equal(takes(k, { root: k.setup.inviteRoot! }, 9), true, "its invitation root");
	assert.equal(takes(k, { identity: id(2) }, 9), true, "a device, whoever brings it");
	assert.equal(takes(k, deviceRoot(2), 9), true, "the invitation root of a device");
	assert.equal(takes(k, { root }, 2), true, "whatever a device has accepted");
	assert.equal(takes(k, { root }, 9), false, "a stranger brings it");
	for (const from of [2, 3, 9]) {
		assert.equal(takes(k, { identity: id(3) }, from), false, `the lost device, from ${from}`);
		assert.equal(takes(k, deviceRoot(3), from), false, `its root, from ${from}`);
	}
	assert.deepEqual([1, 2, 3, 9].map((b) => mayHaveKeys(k, id(b).peerId)), [false, true, false, false]);
	assert.equal(keyRole(k).role, "leads");
	assert.equal(keyRole(await trustOf(folder(t, 4, { roots: [] }))).role, "alone");
	// a list that cannot be read may name anybody as lost: until it can be, nobody gets the key
	k.named.add(toHex(id(2).peerId));
	assert.equal(mayHaveKeys(k, id(2).peerId), true);
	writeFileSync(join(dirname(k.setup.path), "invites", "devices"), "broken");
	assert.equal(mayHaveKeys(k, id(2).peerId), false);
	assert.equal(takes(k, { identity: id(3) }, 3), false);
});

test("a guest follows the node through which it came, not another one that invited it later", async (t) => {
	const dir = withDevices(folder(t, 5, { roots: [], invite: { groups: ["family"] } }), device(6, false));
	const invited = async (r: Root, from: number, key: boolean) => {
		const token = await grant(r, 5, ["echo"], hour(1));
		await hold(dir, token);
		saveHeldRoot(join(dir, "held"), tokenRef(token.token), r.rootId);
		saveHeldFrom(join(dir, "held"), tokenRef(token.token), { peer: id(from).peerId, at: 1, devices: [id(from + 1).peerId, id(from + 2).peerId], lost: [id(from + 2).peerId], ...(key ? { key } : {}) });
	};
	await invited(other, 11, true);
	await invited(root, 21, false);
	saveKeyTodo(dir, { guest: true, founder: false, peers: [] });
	const k = await trustOf(dir);
	assert.equal(takes(k, { identity: id(11) }, 11), true);
	assert.equal(takes(k, { identity: id(11) }, 9), true, "signed by the inviting node, a stranger brings it");
	assert.equal(takes(k, { root: other }, 9), true, "signed with its invitation root");
	assert.equal(takes(k, deviceRoot(9), 12), true, "whatever a device of the inviting node has accepted");
	assert.equal(takes(k, { identity: id(13) }, 11), false, "the lost device of it has signed");
	assert.equal(takes(k, deviceRoot(9), 13), false, "the lost device of it brings it");
	// the other one let it in too, but it does not decide about the network
	for (const from of [21, 22, 9]) assert.equal(takes(k, { identity: id(21) }, from), false);
	assert.equal(takes(k, { root }, 21), false);
	// nobody else excludes this node or its devices
	for (const out of [id(5).peerId, id(6).peerId]) assert.equal(takes(k, { identity: id(11) }, 11, { out: [out] }), false);
	assert.equal(takes(k, { identity: id(11) }, 11, { out: [id(7).peerId] }), true);
	assert.deepEqual([11, 12, 13, 21, 6, 9].map((b) => mayHaveKeys(k, id(b).peerId)), [true, true, false, true, true, false]);
	assert.equal(keyRole(k).role, "follows");
	assert.deepEqual([followsInviter(k.setup, id(12).peerId), followsInviter(k.setup, id(21).peerId)], [true, false]);
});

test("the inviting node of a group is excluded: its other devices are strangers too, unless it is only lost", async (t) => {
	const dir = folder(t, 5, { roots: [], invite: { groups: ["family"] } });
	const invited = async (r: Root, from: number, key: boolean) => {
		const token = await grant(r, 5, ["echo"], hour(1));
		await hold(dir, token);
		saveHeldRoot(join(dir, "held"), tokenRef(token.token), r.rootId);
		saveHeldFrom(join(dir, "held"), tokenRef(token.token), { peer: id(from).peerId, at: 1, devices: [id(from + 1).peerId], ...(key ? { key } : {}) });
	};
	await invited(other, 11, true);
	await invited(root, 21, false);
	saveKeyTodo(dir, { guest: true, founder: false, peers: [] });
	const known = (k: KeyTrust) => (refreshKnownPeers(k.setup), [11, 12, 21, 22].map((b) => [mayHaveKeys(k, id(b).peerId), k.setup.rpc.access!.known!.has(toHex(id(b).peerId))]).flat());
	const hear = (k: KeyTrust, signer: RenewalSigner, out: number) => {
		const { entry } = makeRenewal(k.setup.keys.ring, signer, Date.now(), { out: [id(out).peerId] }, "two");
		assert.equal(takeRenewal(k.setup.keys.ring, entry, ["two"], Date.now(), (x, e) => trustsRenewal(k, id(11).peerId, x, e)), "ok");
	};
	let k = await trustOf(dir);
	assert.deepEqual(known(k), Array(8).fill(true));
	hear(k, { identity: id(11) }, 21);
	assert.deepEqual(known(k), [true, true, true, true, false, false, false, false], "nobody has named the second device, but who invited here is gone");
	// also if only the word of who excluded it is left
	const { ring } = k.setup.keys;
	ring.left = [{ by: renewalMark(id(11).peerId), marks: ring.renewals[0]!.renewal.marks.filter((m) => m.out) }];
	const { entry } = makeRenewal(one(), { root: other }, Date.now(), {}, "two");
	ring.renewals = [];
	assert.equal(takeRenewal(ring, entry, ["two"], Date.now(), () => true), "ok");
	assert.deepEqual(known(k), [true, true, true, true, false, false, false, false]);
	// its own other device says so: then only this one is lost
	k = await trustOf(dir);
	hear(k, { identity: id(12) }, 11);
	assert.deepEqual(known(k), [false, false, true, true, true, true, true, true]);
	assert.equal(takes(k, { identity: id(12) }, 12), true);
});

test("a running node hears that who invited it is excluded: its other devices are strangers at once", async (t) => {
	const dir = folder(t, 5, { limits: { admissionS: 1 } });
	const token = await grant(root, 5, ["echo"], hour(1));
	await hold(dir, token);
	saveHeldRoot(join(dir, "held"), tokenRef(token.token), root.rootId);
	saveHeldFrom(join(dir, "held"), tokenRef(token.token), { peer: id(11).peerId, at: 1, devices: [id(12).peerId] });
	const n = await start(t, dir);
	const [host, port] = n.addresses[0]!.split(":");
	const service = createService([]);
	/** The other device comes without a token. Does it get in? */
	const knock = async () => {
		const sc = await connectHello({ host: host!, port: Number(port) }, { profile: "classic", appKey: "one", seed: seed(12), remote: n.peerId }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
		const c = serveRpc(sc, service);
		sendFrame(c, { type: "pad", bytes: new Uint8Array(0) });
		await Promise.race([c.done, new Promise((r) => setTimeout(r, 1500))]);
		const stays = !c.closed;
		closeRpc(c);
		return stays;
	};
	assert.equal(await knock(), true);
	put(dir, renewed(one(), "two", deviceRoot(1), { out: [id(11).peerId] }));
	await quiet(); // it looks at its file every 20 ms
	assert.equal(await knock(), false);
});

test("with a root of the network neither devices nor inviting nodes count, only it and its tokens", async (t) => {
	const strict = await trustOf(folder(t, 6));
	assert.equal(takes(strict, { root }, 9), true);
	assert.equal(takes(strict, { identity: id(6) }, 9), false);
	assert.equal(keyRole(strict).role, "right");
	const signer: RenewalSigner = { identity: id(8), token: await grant(root, 8, ["node.key.renew"], hour(1)) };
	assert.equal(takes(strict, signer, 9), true);
	const scoped = await trustOf(folder(t, 7, { roots: [{ id: rootIdText(root.rootId), scope: { prefixes: ["node."] } }] }));
	assert.equal(takes(scoped, { root }, 9), false, "a root with a scope");
	assert.equal(takes(scoped, signer, 9), false);
	const dir = folder(t, 8);
	await hold(dir, signer.token!);
	assert.equal(keyRole(await trustOf(dir)).role, "leads");
	assert.equal(keyRole(await trustOf(dir), Date.now() + 2 * 3_600_000).role, "right", "not any more when the token has run out");
	// whoever is excluded signs nothing any more, whatever time the renewal names
	strict.setup.keys.ring = renewed(one(), "two", { root }, { out: [id(8).peerId] });
	const back = makeRenewal(one(), signer, Date.now() - 5000, { back: [id(8).peerId] }, "evil");
	assert.equal(takeRenewal(strict.setup.keys.ring, back.entry, ["evil"], Date.now(), (x, e) => trustsRenewal(strict, undefined, x, e)), "signer");
});

test("a caller without a node learns the new key from the node it calls, and only with a valid token", async (t) => {
	const s = folder(t, 1, { limits: { admissionS: 1 } });
	const at = Date.now() - RENEWAL_SPREAD_MS - DAY;
	put(s, renewed(one(), "two", { root }, { out: [id(5).peerId] }, at));
	const server = await start(t, s);
	const call = async (b: number, appKey: string, tokens: TokenBundle[], to = server): Promise<RpcConn> => {
		const [host, port] = to.addresses[0]!.split(":");
		const sc = await connectHello({ host: host!, port: Number(port) }, { profile: "classic", appKey, seed: seed(b), remote: to.peerId }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
		const c = serveRpc(sc, undefined, { tokens });
		t.after(() => closeRpc(c));
		return c;
	};
	const token = await grant(root, 2, ["echo"], hour(1));
	const ring = one();
	assert.equal(await learnKeys(await call(2, "one", [token]), ring), true);
	assert.equal(ringAt(ring, Date.now()).active, "two");
	const c = await call(2, "two", [token]);
	assert.equal(await learnKeys(c, ring), false, "nothing new");
	// what only the caller knows stays with it
	const more = renewed(ring, "three", { root });
	assert.equal(await learnKeys(c, more), false);
	assert.deepEqual(keysOf(s), ["two", "one"]);
	// no valid token: nothing, and the ring stays as it is
	const without = one();
	const wrong = [[], [await grant(root, 3, ["echo"], hour(-1))], [await grant(other, 3, ["echo"], hour(1))]];
	await Promise.all(wrong.map(async (tokens) => assert.rejects(learnKeys(await call(3, "one", tokens), without))));
	assert.equal(without.renewals.length, 0);
	// a node that has never renewed is not even asked
	const plain = await start(t, folder(t, 4));
	assert.equal(await learnKeys(await call(3, "one", [], plain), one()), false);
});

test("a renewal refused because of a wrong clock is asked for again over the same connection", async (t) => {
	const [s, c] = [folder(t, 1), folder(t, 2)];
	await hold(c, await grant(root, 2, ["echo"], hour(1)));
	const ahead = 6 * 60_000;
	put(s, renewed(one(), "two", { root }, {}, Date.now() + ahead));
	const [server, client] = [await start(t, s), await start(t, c)];
	const conn = await dial(client, server);
	const trust = await trustOf(c);
	let shift = 0;
	trust.setup.keys.now = () => Date.now() + shift;
	let changed = 0;
	const share = createKeyShare({ trust, conns: () => [], changed: () => changed++ });
	await syncKeys(share, conn);
	assert.equal(trust.setup.keys.ring.renewals.length, 0);
	keySweep(share);
	assert.equal(share.running.size, 0, "not at once");
	shift = ahead;
	keySweep(share, share.later.get(conn)!);
	await until("asked again", () => changed === 1);
	assert.deepEqual(ringAt(trust.setup.keys.ring, Date.now()).accept, ["two", "one"]);
	await until("done", () => share.running.size === 0);
	assert.equal(share.later.size, 0);
});

test("in a network that has never renewed its key nothing is sent", async (t) => {
	const trust = await trustOf(folder(t, 1));
	const s = createKeyShare({ trust, conns: () => [], changed: () => {} });
	const { setup } = trust;
	const met = (features: bigint, named?: bigint) => {
		const c = { peer: id(2).peerId, closed: false, sc: { initiator: named === undefined, named, remoteHello: { features } } } as unknown as RpcConn;
		meetKeys(s, c);
		return s.running.delete(c);
	};
	assert.equal(renewalFeatures(setup), FEATURE_KEY_SYNC);
	assert.deepEqual([met(0n), met(FEATURE_KEY_SYNC), met(FEATURE_KEY_SYNC | FEATURE_RENEWED)], [false, false, true]);
	// whoever was dialed leaves the asking to the other side
	assert.deepEqual([met(FEATURE_KEY_SYNC, FEATURE_KEY_SYNC), met(FEATURE_KEY_SYNC | FEATURE_RENEWED, FEATURE_KEY_SYNC)], [false, false]);
	setup.keys.ring = renewed(one(), "two", { root });
	assert.equal(renewalFeatures(setup), FEATURE_KEY_SYNC | FEATURE_RENEWED);
	assert.deepEqual([met(0n), met(FEATURE_KEY_SYNC)], [false, true], "an older node is not asked");
	// unless its first renewal has come since its HELLO: the other side does not know that there is one
	assert.deepEqual([met(FEATURE_KEY_SYNC, FEATURE_KEY_SYNC | FEATURE_RENEWED), met(FEATURE_KEY_SYNC, FEATURE_KEY_SYNC)], [false, true]);
});

test("the first renewal comes between the HELLO and the first message: whoever was dialed asks (HS5)", async (t) => {
	const s = folder(t, 1);
	const server = await start(t, s);
	const [host, port] = server.addresses[0]!.split(":");
	let asked = 0;
	const service = createService([{ name: KEY_SYNC, id: KEY_SYNC_ID, kind: KIND.duplex, stream: async () => (asked++, null) }]);
	const cfg = { profile: "classic" as const, appKey: "one", seed: seed(2), remote: server.peerId };
	const hello = { features: FEATURE_KEY_SYNC, manifestHash: service.manifestHash, tokenRefs: [] };
	const open = () => connectHello({ host: host!, port: Number(port) }, cfg, hello);
	const speak = (sc: SecureConn) => {
		const c = serveRpc(sc, service);
		t.after(() => closeRpc(c));
		sendFrame(c, { type: "pad", bytes: new Uint8Array(0) });
	};
	const before = await open();
	put(s, renewed(one(), "two", { root }));
	let after = await open();
	while (!(after.remoteHello!.features & FEATURE_RENEWED)) {
		after.socket.destroy();
		await new Promise((r) => setTimeout(r, 150)); // at most 10 handshakes per second
		after = await open();
	}
	speak(before);
	await until("asked", () => asked === 1);
	// who knows from the HELLO that there is something asks by itself
	speak(after);
	await quiet();
	assert.equal(asked, 1);
});

/** A guest of the node `from` with the invitation root `r`; `devices`: those of `from`. */
async function guestOf(t: TestContext, b: number, from: number, r: Root, devices: number[]): Promise<KeyTrust> {
	const dir = folder(t, b, { roots: [], invite: { groups: ["family"] } });
	const token = await grant(r, b, ["echo"], hour(1));
	await hold(dir, token);
	saveHeldRoot(join(dir, "held"), tokenRef(token.token), r.rootId);
	saveHeldFrom(join(dir, "held"), tokenRef(token.token), { peer: id(from).peerId, at: 1, devices: devices.map((d) => id(d).peerId), key: true });
	saveKeyTodo(dir, { guest: true, founder: false, peers: [] });
	return trustOf(dir);
}

test("a thief readmits itself in advance: all of it goes with the exclusion, also where an honest node has passed it on", async (t) => {
	// 1 owns the devices 2 and 3, 3 is stolen; 5 is a guest of 1, and 7 one of 5; nobody knows 9
	const owner = await trustOf(withDevices(folder(t, 1, { roots: [], invite: { groups: ["family"] } }), device(2, false), device(3, false)));
	const mine = { root: owner.setup.inviteRoot! };
	const thief = createRoot(seed(103), "classic").rootId;
	const nodes = async () => ({ tablet: await trustOf(withDevices(folder(t, 2, { roots: [], invite: { groups: ["family"] } }), { ...device(1, false), rootId: mine.root.rootId }, device(3, false))), guest: await guestOf(t, 5, 1, mine.root, [2, 3]), far: await guestOf(t, 7, 5, other, []) });
	const now = Date.now();
	const ringOf = (k: KeyTrust) => k.setup.keys.ring;
	/** Hands `x` over as `node.key.sync` does. */
	const give = (to: KeyTrust, from: number, x: { entry: RenewalEntry; by?: Uint8Array[] }, keys: string[]) => takeRenewal(ringOf(to), x.entry, keys, now, (r, e) => trustsRenewal(to, id(from).peerId, r, e, x.by));
	const loss = makeRenewal(one(), mine, now, { fast: true, out: [id(3).peerId, thief] }, "after");
	const signers: Array<[RenewalSigner, string]> = [[{ identity: id(3) }, "its own key"], [deviceRoot(3), "its invitation root"], [{ identity: id(9) }, "somebody unknown"]];
	for (const [signer, name] of signers) {
		const early = makeRenewal(one(), signer, now + 4 * 60_000, { fast: true, back: [id(3).peerId, thief] }, "evil");
		const { tablet, guest, far } = await nodes();
		for (const x of [tablet, guest]) assert.equal(give(x, 3, early, ["evil"]), "ok", `${name}: until then it is an own device`);
		const passed = offeredRenewals(guest)[0]!;
		assert.equal(give(far, 5, passed, ["evil"]), "ok");
		assert.deepEqual(ringOf(far).renewals[0]!.by, [id(5).peerId, ...(signer === signers[0]![0] ? [] : [id(3).peerId])].map(renewalMark), "on whose word");
		for (const [x, from] of [[tablet, 1], [guest, 1], [far, 5]] as const) {
			assert.equal(give(x, from, loss, ["after"]), "ok", name);
			assert.deepEqual([ringOf(x).renewals.length, isExcluded(ringOf(x), id(3).peerId), isExcluded(ringOf(x), thief)], [1, true, true], name);
			assert.deepEqual(ringAt(ringOf(x), now + DAY).accept, ["after", "one"], "its key opens nothing");
			// the other way round: it comes too late, from it and from one that has not heard of it yet
			assert.deepEqual([give(x, 3, early, ["evil"]), give(x, from, passed, ["evil"])], ["signer", "signer"], name);
		}
	}
});

test("on whose word a renewal counts travels with it and stays in the file, but not without end", async (t) => {
	const invite = { roots: [], invite: { groups: ["family"] } };
	const [a, b] = [withDevices(folder(t, 1, invite), device(2, false), device(3, false)), withDevices(folder(t, 2, invite), device(1, false))];
	const r = one();
	assert.equal(takeRenewal(r, makeRenewal(r, { root: other }, Date.now(), {}, "two").entry, ["two"], Date.now(), () => ({ by: [renewalMark(id(3).peerId)] })), "ok");
	put(a, r);
	const [na, nb] = [await start(t, a), await start(t, b)];
	const conn = await dial(nb, na);
	await until("handed over", () => existsSync(join(b, RENEWALS_FILE)));
	assert.deepEqual(ringOf(b).renewals.map((x) => x.by), [[id(1), id(3)].map((x) => renewalMark(x.peerId))]);
	const k = await trustOf(b);
	const { renewal, entry } = r.renewals[0]!;
	const path = (n: number) => trustsRenewal(k, id(1).peerId, renewal, entry, new Array(n).fill(renewalMark(id(8).peerId)));
	assert.deepEqual([path(MAX_RENEWAL_PATH - 1) !== false, path(MAX_RENEWAL_PATH)], [true, false]);
	const more = renewalEntryValue(makeRenewal(r, { root: other }, Date.now(), {}, "three").entry);
	const mark = renewalMark(id(8).peerId);
	for (const item of [[more, ["three"]], [more, ["three"], null], [more, ["three"], [mark.subarray(1)]], [more, ["three"], new Array(MAX_RENEWAL_PATH + 1).fill(mark)]])
		await assert.rejects(ask(conn, [new Uint8Array(16)], [item]), refused(CODE.badRequest));
});

test("what others would refuse is not offered if the rest says the same", async (t) => {
	const k = await trustOf(folder(t, 1));
	const token = await grant(root, 8, ["node.key.renew"], hour(1));
	const now = Date.now();
	const first = renewed(one(), "two", { identity: id(8), token }, {}, now);
	k.setup.keys.ring = renewed(first, "three", { root }, {}, now);
	assert.equal(offeredRenewals(k).length, 2, "both signers count");
	k.setup.keys.now = () => now + 2 * 3_600_000;
	assert.deepEqual(offeredRenewals(k).map((x) => x.renewal.signer), [root.rootId], "the token has run out");
	k.setup.keys.ring = first;
	assert.equal(offeredRenewals(k).length, 1, "nobody else says it: perhaps it is only this clock");
});

test("the word of a lost device does not count on the path either, also if the ring does not exclude it yet", async (t) => {
	const { entry } = makeRenewal(one(), { identity: id(9) }, Date.now(), {}, "evil");
	for (const lost of [false, true]) {
		const k = await trustOf(withDevices(folder(t, 1, { roots: [], invite: { groups: ["family"] } }), device(2, false), device(3, lost)));
		const took = takeRenewal(one(), entry, ["evil"], Date.now(), (x, e) => trustsRenewal(k, id(2).peerId, x, e, [renewalMark(id(3).peerId)]));
		assert.equal(took, lost ? "signer" : "ok");
	}
});
