// A node renews the key of its network itself (SPEC 2.6, PLANUNG GS2, GS5): on request, for a lost
// device, for those who wait to be excluded, and after two have renewed at the same time. Same cases
// in go/key_renew_test.go and rust/tests/key_renew.rs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { encodeValue, type Value } from "./cbor.ts";
import { loadNodeConfig } from "./config-load.ts";
import { createIdentity, type Identity, type PeerId } from "./identity.ts";
import { INVITE_DEVICE, INVITE_GUEST, INVITE_MUTUAL, inviteCodeHash, parseInvite } from "./invite.ts";
import { createInvite, loadInviteDevices, saveInviteDevices } from "./invites.ts";
import { saveInviteRecord } from "./invite-records.ts";
import { adminKeyMethods, createKeyRenew, deviceLost, KEY_RENEW_EVERY_MS, KEY_RENEW_LOST_MS, KEY_RENEW_SPREAD_MS, type KeyRenew, type KeyRenewRequest, keyDuty, keyStatus, requestRenewal } from "./key-renew.ts";
import { decodeKeyTodo, encodeKeyTodo, KEY_TODO_FILE, loadKeyTodo, putKeyTodo, saveKeyTodo } from "./key-todo.ts";
import { followsInviter, keyRole, noteRole, offeredRenewals, ownRootOf, trustsRenewal } from "./key-trust.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { loadHeldFrom, nodeFromConfig, saveHeld, saveHeldFrom, saveHeldRoot } from "./node.ts";
import { appKeyId, createKeyRing, isExcluded, type KeyRing, makeRenewal, MAX_RENEWAL_KEYS, MAX_RENEWAL_MARKS, RENEWAL_FAST_MS, RENEWAL_GRACE_MS, RENEWAL_MARK_KEEP_MS, RENEWAL_SPREAD_MS, ringAt, ringKey, ringKeys, takeRenewal } from "./renewals.ts";
import { createRoot, issueToken, type Root, rootIdText } from "./roots.ts";
import { isCallError } from "./rpc.ts";
import { runNode } from "./run.ts";
import { tokenRef } from "./token.ts";

const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 4, 12);
const seed = (b: number) => new Uint8Array(32).fill(b);
const id = (b: number): Identity => createIdentity(seed(b), "classic");
const peer = (b: number): PeerId => id(b).peerId;
const root = createRoot(seed(90), "classic");
const deviceRoot = (b: number): Root => createRoot(seed(b + 100), "classic");
const device = (b: number, lost = false) => ({ peer: peer(b), rootId: deviceRoot(b).rootId, lost, todo: [] });

/** A node that is not running, with a clock that only moves when told, and what it told the others. */
type Bench = { k: KeyRenew; dir: string; now: number; told: number };
async function bench(t: TestContext, b: number, o: { extra?: object; devices?: number[]; part?: number; now?: number } = {}): Promise<Bench> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-renew-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), `${toHex(seed(b))}\n`);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], roots: [], invite: { groups: ["family"] }, mdns: false, local: false, ...o.extra }));
	if (o.devices) {
		mkdirSync(join(dir, "invites"), { recursive: true });
		saveInviteDevices(dir, { devices: o.devices.map((d) => device(d)), gone: [] });
	}
	const x: Bench = { dir, now: o.now ?? T0, told: 0, k: undefined! };
	const setup = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")), () => x.now);
	x.k = createKeyRenew({ trust: { setup, ownRoot: ownRootOf(setup), named: new Set(), calls: () => [] }, changed: () => x.told++, part: o.part ?? 0.5 });
	return x;
}
const ringOf = (x: Bench) => x.k.trust.setup.keys.ring;
const keysOf = (r: KeyRing) => [...r.keys.values()].map((k) => k.key);
const outOf = (x: Bench, b: number) => isExcluded(ringOf(x), peer(b));
const todoOf = (x: Bench) => loadKeyTodo(x.dir).peers.map((p) => p.state);
const status = (x: Bench) => keyStatus(x.k) as { [key: string]: Value };
/** Hands over what `from` knows, as `node.key.sync` does. */
function tell(from: Bench, to: Bench): string[] {
	const by = from.k.trust.setup.identity.peerId;
	return offeredRenewals(from.k.trust).map((e) => takeRenewal(ringOf(to), e.entry, keysOf(ringOf(from)), to.now, (r, y) => trustsRenewal(to.k.trust, by, r, y, e.by)));
}
const refused = (message: RegExp) => (e: unknown) => isCallError(e) && message.test(e.message);

test("renew on request: 7 days, fast 1 hour, exclude and admit again", async (t) => {
	const x = await bench(t, 1);
	assert.deepEqual(status(x), { role: "leads", since: 0, next: null, old: null, out: [], waiting: [], renews: null });
	assert.deepEqual(requestRenewal(x.k, { out: [peer(9)] }), { from: T0 + RENEWAL_SPREAD_MS, also: [] });
	assert.equal(x.told, 1);
	assert.ok(outOf(x, 9), "excluded at once, not only with the switch");
	assert.equal(ringAt(ringOf(x), T0).active, "one");
	assert.deepEqual(status(x), { role: "leads", since: 0, next: T0 + RENEWAL_SPREAD_MS, old: null, out: [{ peer: peer(9), time: T0 }], waiting: [], renews: null });
	x.now = T0 + RENEWAL_SPREAD_MS;
	assert.notEqual(ringAt(ringOf(x), x.now).active, "one");
	assert.equal(status(x)["old"], x.now + RENEWAL_GRACE_MS, "so long the old key still opens the handshake");
	assert.deepEqual(requestRenewal(x.k, { fast: true, back: [peer(9)] }), { from: x.now + RENEWAL_FAST_MS, also: [] });
	assert.equal(outOf(x, 9), false);
	assert.deepEqual([status(x)["out"], loadKeyTodo(x.dir).peers], [[], []]);
	x.now += RENEWAL_FAST_MS + RENEWAL_GRACE_MS;
	assert.equal(status(x)["old"], null);
	assert.equal(JSON.stringify(status(x)).includes(ringAt(ringOf(x), x.now).active), false, "the status never names a key");
});

test("later: exclusions are collected, at most one new key in 7 days by itself", async (t) => {
	const x = await bench(t, 1);
	assert.notEqual(requestRenewal(x.k, { later: true, out: [peer(7)] }).from, null, "the first one at once");
	x.now += DAY;
	assert.deepEqual(requestRenewal(x.k, { later: true, out: [peer(8)] }), { from: null, also: [] });
	assert.deepEqual(requestRenewal(x.k, { later: true, out: [peer(9)] }), { from: null, also: [] });
	assert.deepEqual([outOf(x, 8), todoOf(x)], [false, ["done", "wait", "wait"]]);
	assert.equal(status(x)["renews"], T0 + KEY_RENEW_EVERY_MS);
	assert.deepEqual(requestRenewal(x.k, { later: true, back: [peer(9)] }), { from: null, also: [] }, "whoever only waits is simply taken out");
	assert.deepEqual(todoOf(x), ["done", "wait"]);
	x.now = T0 + KEY_RENEW_EVERY_MS + KEY_RENEW_SPREAD_MS / 2 - 1;
	keyDuty(x.k);
	assert.equal(outOf(x, 8), false);
	x.now++;
	keyDuty(x.k);
	assert.deepEqual([outOf(x, 8), outOf(x, 9), todoOf(x)], [true, false, ["done", "done"]]);
	const { told } = x;
	x.now += 30 * DAY;
	keyDuty(x.k);
	assert.equal(x.told, told, "without a reason there is no new key");
	// the key in use counts for the waiting time as well, although no renewal names it any more
	ringOf(x).last = { id: appKeyId("in use"), seq: x.now - DAY, from: x.now - DAY };
	assert.equal(requestRenewal(x.k, { later: true, out: [peer(4)] }).from, null);
	delete ringOf(x).last;
	// a request without `later` does not wait
	requestRenewal(x.k, { later: true, out: [peer(6)] });
	assert.notEqual(requestRenewal(x.k, { out: [peer(5)] }).from, null);
	assert.deepEqual([outOf(x, 5), outOf(x, 6)], [true, true]);
});

test("many renewals in a row: the key in use stays, and a thief cannot delay that a device is lost with them", async (t) => {
	const x = await bench(t, 1, { devices: [2] });
	for (let i = 0; i < MAX_RENEWAL_KEYS - 1; i++, x.now += 60_000) requestRenewal(x.k, {});
	for (const c of [{}, { fast: true }, { back: [peer(9)] }]) assert.throws(() => requestRenewal(x.k, c), (e: unknown) => isCallError(e, CODE.tooMany));
	assert.deepEqual([requestRenewal(x.k, { later: true, out: [peer(9)] }), todoOf(x)], [{ from: null, also: [] }, ["wait"]]);
	assert.equal(ringAt(ringOf(x), x.now).active, "one");
	// whoever is to be excluded now does not wait: the thief itself may have used up the room
	const z = await bench(t, 1);
	for (let i = 0; i < MAX_RENEWAL_KEYS; i++, z.now += 60_000) {
		const flood = makeRenewal(ringOf(z), { root: deviceRoot(2) }, z.now);
		assert.equal(takeRenewal(ringOf(z), flood.entry, [flood.key], z.now, () => true), "ok");
	}
	assert.throws(() => requestRenewal(z.k, {}), (e: unknown) => isCallError(e, CODE.tooMany));
	assert.equal(requestRenewal(z.k, { fast: true, out: [peer(2)] }).from, z.now + RENEWAL_FAST_MS);
	assert.ok(outOf(z, 2));
	assert.equal(ringOf(x).renewals[0]!.renewal.keys.length, MAX_RENEWAL_KEYS, "the newest renewal still names the key in use");
	saveInviteDevices(x.dir, { devices: [device(2, true)], gone: [] });
	const y = await bench(t, 1, { devices: [2] });
	x.k.trust.setup.keys.ring.renewals.forEach((r) => y.k.trust.setup.keys.ring.renewals.push(r));
	x.k.trust.setup.keys.ring.keys.forEach((key, id) => y.k.trust.setup.keys.ring.keys.set(id, key));
	assert.equal(deviceLost(x.k, peer(2), true), true, "a loss waits for nothing");
	assert.deepEqual([outOf(x, 2), todoOf(x)], [true, ["done", "done"]]);
	const { renewal, entry } = ringOf(x).renewals[0]!;
	assert.equal(renewal.keys.length, MAX_RENEWAL_KEYS);
	// who hears only of this renewal goes on with the key in use, too, and switches after an hour
	const only = createKeyRing("one");
	assert.equal(takeRenewal(only, entry, [ringKey(ringOf(x), renewal.keys[0]!.id)!], x.now, () => true), "ok");
	assert.equal(ringAt(only, x.now).active, "one");
	assert.equal(ringAt(only, x.now + RENEWAL_FAST_MS).active, ringAt(ringOf(x), x.now + RENEWAL_FAST_MS).active);
	// the other own device, too, if the first one could not
	saveInviteDevices(y.dir, { devices: [device(2, true)], gone: [] });
	y.now = x.now;
	deviceLost(y.k, peer(2), false);
	y.now += KEY_RENEW_LOST_MS;
	keyDuty(y.k);
	assert.deepEqual([outOf(y, 2), todoOf(y)], [true, ["done"]]);
});

test("whoever was excluded by somebody else or invited again does not wait any more", async (t) => {
	const x = await bench(t, 1, { devices: [2] });
	requestRenewal(x.k, {});
	x.now += DAY;
	requestRenewal(x.k, { later: true, out: [peer(8), peer(9)] });
	const { entry, key } = makeRenewal(ringOf(x), { root: deviceRoot(2) }, x.now, { out: [peer(8)] });
	assert.equal(takeRenewal(ringOf(x), entry, [key], x.now, (r, e) => trustsRenewal(x.k.trust, undefined, r, e)), "ok");
	const s = Math.floor(x.now / 1000);
	const record = (b: number, created: number) => ({ codeHash: inviteCodeHash(new Uint8Array(16).fill(b)), groups: ["family"], uses: 0, expires: s + 60, validS: 60, flags: 0, anywhere: false, created, label: null, net: null, redeemed: [{ peer: peer(9), time: s + 1, until: s + 60, tokens: [] }] });
	// an invitation that was there before does not count: the peer may have known it all along
	saveInviteRecord(x.dir, record(1, s));
	keyDuty(x.k);
	assert.deepEqual(loadKeyTodo(x.dir).peers, [{ peer: peer(8), since: x.now, state: "done" }, { peer: peer(9), since: x.now, state: "wait" }]);
	saveInviteRecord(x.dir, record(2, s + 1));
	keyDuty(x.k);
	assert.deepEqual(loadKeyTodo(x.dir).peers, [{ peer: peer(8), since: x.now, state: "done" }]);
	x.now += RENEWAL_MARK_KEEP_MS;
	keyDuty(x.k);
	assert.deepEqual(loadKeyTodo(x.dir).peers, [], "its peer ID is not kept longer than the exclusion");
});

test("a lost device: excluded at once where it was reported, the other device only helps out", async (t) => {
	const [a, b] = [await bench(t, 1, { devices: [2, 3] }), await bench(t, 2, { devices: [1, 3] })];
	const lose = (x: Bench) => saveInviteDevices(x.dir, { devices: loadInviteDevices(x.dir).devices.map((d) => (toHex(d.peer) === toHex(peer(3)) ? { ...d, lost: true } : d)), gone: [] });
	lose(a);
	lose(b);
	assert.equal(deviceLost(b.k, peer(3), false), false, "the other one waits");
	keyDuty(b.k);
	assert.deepEqual([outOf(b, 3), b.told], [false, 0]);
	assert.equal(deviceLost(a.k, peer(3), true), true);
	assert.deepEqual([outOf(a, 3), isExcluded(ringOf(a), deviceRoot(3).rootId)], [true, true], "peer ID and invitation root");
	assert.equal(ringKeys(ringOf(a))[0]!.from, T0 + RENEWAL_FAST_MS);
	assert.deepEqual((status(a)["out"] as Value[]).length, 1, "shown as one");
	// a key in 7 days was already on its way: the one after the loss overtakes it
	const later = await bench(t, 1, { devices: [2, 3] });
	requestRenewal(later.k, {});
	later.now += DAY;
	deviceLost(later.k, peer(3), true);
	assert.equal(status(later)["next"], later.now + RENEWAL_FAST_MS);
	// it has heard of it: nothing left to do
	assert.deepEqual(tell(a, b), ["ok"]);
	b.now += KEY_RENEW_LOST_MS;
	keyDuty(b.k);
	assert.deepEqual([b.told, todoOf(b), ringOf(b).renewals.length], [0, ["done"], 1]);

	// if the other one could not do it, e.g. because it was switched off right after, this one does
	const c = await bench(t, 2, { devices: [1, 3] });
	lose(c);
	deviceLost(c.k, peer(3), false);
	c.now += KEY_RENEW_LOST_MS / 2;
	keyDuty(c.k);
	assert.deepEqual([c.told, outOf(c, 3), ringKeys(ringOf(c))[0]!.from], [1, true, c.now + RENEWAL_FAST_MS]);
	assert.equal(tell(c, a).includes("signer"), false, "both together are fine as well");
	assert.equal(ringAt(ringOf(a), a.now + DAY).active, ringAt(ringOf(c), a.now + DAY).active);
});

test("a thief with a device has excluded the others: reporting it lost brings them back", async (t) => {
	const x = await bench(t, 1, { devices: [2, 3] });
	const { entry, key } = makeRenewal(ringOf(x), { root: deviceRoot(3) }, x.now, { fast: true, out: [peer(1), peer(2), deviceRoot(2).rootId] });
	assert.equal(takeRenewal(ringOf(x), entry, [key], x.now, (r, e) => trustsRenewal(x.k.trust, peer(3), r, e)), "ok", "until then it is an own device");
	saveInviteDevices(x.dir, { devices: [device(2), device(3, true)], gone: [] });
	assert.equal(deviceLost(x.k, peer(3), true), true);
	assert.deepEqual([outOf(x, 1), outOf(x, 2), isExcluded(ringOf(x), deviceRoot(2).rootId), outOf(x, 3)], [false, false, false, true]);
	assert.notEqual(ringKeys(ringOf(x))[0]!.id, ringKeys(ringOf(x))[1]!.id);
	// and it cannot do it again: nothing it signs counts any more
	const again = makeRenewal(ringOf(x), { root: deviceRoot(3) }, x.now, { back: [peer(3)] });
	assert.equal(takeRenewal(ringOf(x), again.entry, [again.key], x.now, (r, e) => trustsRenewal(x.k.trust, peer(2), r, e)), "signer");
});

test("two renewals at the same time: an exclusion that one did not know needs one more key, and only one", async (t) => {
	const [a, b] = [await bench(t, 1, { devices: [2], part: 0.2 }), await bench(t, 2, { devices: [1], part: 0.8, now: T0 + 5 })];
	requestRenewal(a.k, { out: [peer(9)] });
	requestRenewal(b.k, {});
	tell(a, b);
	tell(b, a);
	const both = ringKeys(ringOf(a))[0]!;
	// b did not know that 9 is out: 9 may have got its key
	for (const x of [a, b]) {
		keyDuty(x.k);
		assert.deepEqual(ringKeys(ringOf(x))[0], both, "not at once, or both would do it");
		x.now += 0.2 * KEY_RENEW_SPREAD_MS;
		keyDuty(x.k);
	}
	assert.notDeepEqual(ringKeys(ringOf(a))[0], both);
	assert.deepEqual(ringKeys(ringOf(b))[0], both);
	tell(a, b);
	const { told } = a;
	for (const x of [a, b]) {
		x.now += DAY;
		keyDuty(x.k);
	}
	assert.deepEqual([a.told, b.told], [told, 1], "then there is peace");
	assert.deepEqual(ringKeys(ringOf(a)), ringKeys(ringOf(b)));
});

test("the token of the signer runs out: signed once more in time, the key stays", async (t) => {
	const strict = { roots: [rootIdText(root.rootId)], invite: undefined };
	const day = (n: number) => new Date(T0 + n * DAY);
	const x = await bench(t, 1, { extra: strict, part: 0 });
	const hold = (b: number, until: number) => issueToken(root, { holder: peer(b), rights: ["node.key.renew"], expires: day(until) });
	assert.throws(() => requestRenewal(x.k, {}), refused(/no token gives this node the right/));
	const other = { identity: id(8), token: await hold(8, 10) };
	const { entry, key } = makeRenewal(ringOf(x), other, x.now, { out: [peer(9)] });
	const trusted = (y: Bench) => takeRenewal(ringOf(y), entry, [key], y.now, (r, e) => trustsRenewal(y.k.trust, undefined, r, e));
	assert.equal(trusted(x), "ok");
	x.k.trust.setup.held.push(await hold(1, 60));
	x.now = T0 + 2 * DAY;
	keyDuty(x.k);
	assert.equal(x.told, 0, "still valid for long enough");
	x.now = T0 + 4 * DAY;
	keyDuty(x.k);
	keyDuty(x.k);
	assert.equal(x.told, 1, "once, not with every look");
	assert.equal(ringKeys(ringOf(x))[0]!.seq, T0, "no new key");
	// a node that was away for long: the first signature does not count any more, the second does
	const away = await bench(t, 2, { extra: strict, now: T0 + 40 * DAY });
	assert.equal(trusted(away), "signer");
	x.now = away.now;
	assert.deepEqual(tell(x, away), ["ok"]);
	assert.ok(outOf(away, 9));
});

test("who may not renew: a guest, a node without the right, one without invitations; and nobody excludes itself", async (t) => {
	const guest = await bench(t, 1);
	guest.k.trust.setup.keyTodo.guest = true;
	assert.throws(() => requestRenewal(guest.k, {}), refused(/the node that invited this one/));
	assert.equal(deviceLost(guest.k, peer(3), true), false);
	const alone = await bench(t, 1, { extra: { invite: undefined } });
	assert.throws(() => requestRenewal(alone.k, {}), refused(/invitations are off/));
	for (const x of [guest, alone]) {
		keyDuty(x.k);
		assert.deepEqual([x.told, ringOf(x).renewals.length], [0, 0]);
	}
	const x = await bench(t, 1, { devices: [2] });
	assert.throws(() => requestRenewal(x.k, { out: [peer(1)] }), refused(/cannot exclude itself/));
	assert.throws(() => requestRenewal(x.k, { out: [peer(2)] }), refused(/report it lost/));
	const renew = adminKeyMethods(x.k)[1]!;
	const ask = (...args: Value[]) => renew.handler!({ args } as never, undefined as never) as unknown;
	for (const [args, message] of [[[{ out: [new Uint8Array(3)] }], /args\[0\]\.out\[0\]: not a valid peer ID/], [[{ all: true }], /args\[0\]\.all: unknown/], [[{ fast: 1 }], /args\[0\]\.fast: bool/], [[null], /\[\? \{\}\]/], [[{}, {}], /\[\? \{\}\]/]] as Array<[Value[], RegExp]>)
		assert.throws(() => ask(...args), refused(message));
	assert.deepEqual([x.told, ringOf(x).renewals.length], [0, 0]);
});

test("through whom a node came into the network decides who renews, also from device to device", async (t) => {
	const dirs = [1, 2, 3, 4].map((b) => {
		const dir = mkdtempSync(join(tmpdir(), "alligator-renew-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(join(dir, "node.seed"), `${toHex(seed(b))}\n`);
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], roots: [], invite: { groups: ["family"], confirm: false }, mdns: false, local: false }));
		return dir;
	});
	const nodes = await Promise.all(dirs.map((dir) => runNode(join(dir, "node.json"))));
	t.after(() => Promise.all(nodes.map((n) => n.close())));
	const invite = async (from: number, to: number, o: object) => {
		const at = parseMultiaddr(`/ip4/127.0.0.1/tcp/${nodes[from]!.addresses[0]!.split(":").at(-1)}`);
		const { text } = createInvite(dirs[from]!, { groups: ["family"], confirm: false }, nodes[from]!.peerId, "one", [at], { groups: ["family"], ...o }, Math.floor(Date.now() / 1000));
		await nodes[to]!.acceptInvite(text, { device: (o as { device?: boolean }).device === true });
		return parseInvite(text).flags;
	};
	const [founder, tablet, guest, phone] = [0, 1, 2, 3] as const;
	assert.equal(await invite(founder, tablet, { device: true }), INVITE_MUTUAL | INVITE_DEVICE);
	await invite(tablet, guest, {});
	assert.equal(await invite(guest, phone, { device: true }), INVITE_MUTUAL | INVITE_DEVICE | INVITE_GUEST);
	await invite(guest, founder, {});
	const setupOf = async (dir: string) => nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const roles = () =>
		Promise.all(
			dirs.map(async (dir) => {
				const setup = await setupOf(dir);
				return keyRole({ setup, ownRoot: ownRootOf(setup), named: new Set(), calls: () => [] }).role;
			}),
		);
	const noted = () => dirs.map((dir) => (({ guest, founder }) => (guest ? "guest" : founder ? "founder" : ""))(loadKeyTodo(dir)));
	assert.deepEqual(await roles(), ["leads", "leads", "follows", "follows"], "the founder stays it, although the guest has invited it, too");
	assert.deepEqual(noted(), ["founder", "founder", "guest", "guest"]);
	await Promise.all(nodes.map((n) => n.close()));

	// renewals.todo is gone: every node reads from its tokens what it was, nothing is guessed
	const start = async () => {
		for (const dir of dirs) noteRole(await setupOf(dir));
	};
	for (const dir of dirs) rmSync(join(dir, KEY_TODO_FILE));
	await start();
	assert.deepEqual([noted(), await roles()], [["founder", "founder", "guest", "guest"], ["leads", "leads", "follows", "follows"]]);

	// folders from before 0.156, without any note: the guest came in through the first whose invitation it
	// accepted, the founder had a device before it accepted one, and a device cannot know better
	const froms = async (dir: string) => (await setupOf(dir)).held.map((b) => tokenRef(b.token)).filter((ref) => ((f) => f && !f.back)(loadHeldFrom(join(dir, "held"), ref)));
	for (const dir of dirs) {
		for (const ref of await froms(dir)) {
			const { key: _key, guest: _guest, settled: _settled, ...old } = loadHeldFrom(join(dir, "held"), ref)!;
			saveHeldFrom(join(dir, "held"), ref, { ...old, at: dir === dirs[guest] ? old.at - 10 : old.at });
		}
		rmSync(join(dir, KEY_TODO_FILE));
	}
	await start();
	assert.deepEqual([noted(), await roles()], [["founder", "founder", "guest", "founder"], ["leads", "leads", "follows", "leads"]]);
	const lines = async (dir: string) => (await froms(dir)).map((ref) => (({ key, guest, settled }) => [key ?? false, guest ?? false, settled ?? false])(loadHeldFrom(join(dir, "held"), ref)!));
	assert.deepEqual(await Promise.all(dirs.map(lines)), [[[false, false, true]], [[false, false, true]], [[true, true, true]], [[false, false, true]]]);
	// once settled it stays so: the same folders without renewals.todo a second time
	for (const dir of dirs) rmSync(join(dir, KEY_TODO_FILE));
	await start();
	assert.deepEqual(noted(), ["founder", "founder", "guest", "founder"]);
});

test("a token that is only bound to a node is no invitation; one of an invitation the node did not follow makes it a founder", async (t) => {
	const kept = async (b: number, invited: boolean) => {
		const x = await bench(t, b);
		const token = await issueToken(root, { holder: peer(b), rights: ["echo"], expires: new Date(T0 + 60 * DAY) });
		const [held, ref] = [join(x.dir, "held"), tokenRef(token.token)];
		saveHeld(held, token);
		if (invited) {
			saveHeldRoot(held, ref, root.rootId);
			// as 0.157 left it when the node accepted an invitation
			saveKeyTodo(x.dir, { guest: false, founder: false, peers: [] });
		}
		saveHeldFrom(held, ref, { peer: peer(9), at: 1 });
		const setup = await nodeFromConfig(await loadNodeConfig(join(x.dir, "node.json")), () => T0);
		noteRole(setup);
		const { guest, founder } = loadKeyTodo(x.dir);
		return [guest, founder, loadHeldFrom(held, ref)!.settled ?? false, followsInviter(setup, peer(5))];
	};
	// as `alligator allow` leaves it: the node still comes into a network through the first invitation
	assert.deepEqual(await kept(1, false), [false, false, false, true]);
	// others had come in through it, although no record says so any more
	assert.deepEqual(await kept(2, true), [false, true, true, false]);
});

test("two invitations accepted at the same time: the node follows only one of them", async (t) => {
	const dirs = [1, 2, 3].map((b) => {
		const dir = mkdtempSync(join(tmpdir(), "alligator-renew-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(join(dir, "node.seed"), `${toHex(seed(b))}\n`);
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], roots: [], invite: { groups: ["family"], confirm: false }, mdns: false, local: false }));
		return dir;
	});
	const nodes = await Promise.all(dirs.map((dir) => runNode(join(dir, "node.json"))));
	t.after(() => Promise.all(nodes.map((n) => n.close())));
	const texts = [0, 1].map((from) => {
		const at = parseMultiaddr(`/ip4/127.0.0.1/tcp/${nodes[from]!.addresses[0]!.split(":").at(-1)}`);
		return createInvite(dirs[from]!, { groups: ["family"], confirm: false }, nodes[from]!.peerId, "one", [at], { groups: ["family"] }, Math.floor(Date.now() / 1000)).text;
	});
	const refs = (await Promise.all(texts.map((x) => nodes[2]!.acceptInvite(x)))).map((r) => r.ref);
	assert.deepEqual(refs.map((r) => loadHeldFrom(join(dirs[2]!, "held"), r)!.key ?? false).sort(), [false, true]);
});

test("renewals.todo: strict, and never grows without end", async (t) => {
	const x = await bench(t, 1);
	const todo = { guest: true, founder: false, peers: [{ peer: peer(7), since: T0, state: "wait" as const }, { peer: peer(8), since: T0, state: "done" as const }] };
	saveKeyTodo(x.dir, todo);
	assert.deepEqual(loadKeyTodo(x.dir), todo);
	assert.deepEqual(new Uint8Array(readFileSync(join(x.dir, KEY_TODO_FILE))), encodeKeyTodo(todo));
	assert.deepEqual(decodeKeyTodo(encodeValue([1, true, [[peer(7), T0, 0]]])), { guest: true, founder: false, peers: [todo.peers[0]] }, "the form before 0.163");
	for (const bad of [[3, false, false, []], [2, false, []], [1, false, false, []], [2, true, true, []], [2, 0, false, []], [2, false, 0, []], [1, false], [2, false, false, [[peer(7), T0, 3]]], [2, false, false, [[peer(7), -1, 0]]], [2, false, false, [[new Uint8Array(4), T0, 0]]], [2, false, false, [[peer(7), T0]]]] as Value[])
		assert.throws(() => decodeKeyTodo(encodeValue(bad)), /renewals\.todo is broken/);
	const long = { guest: false, founder: false, peers: [{ peer: peer(1), since: 0, state: "wait" as const }] };
	for (let i = 0; i <= MAX_RENEWAL_MARKS; i++) putKeyTodo(long, { peer: createIdentity(new Uint8Array(32).map((_, j) => (j === 0 ? i & 255 : j === 1 ? i >> 8 : 77)), "classic").peerId, since: i, state: "done" });
	assert.deepEqual([long.peers.length, long.peers[0]!.state], [MAX_RENEWAL_MARKS, "wait"], "who still waits stays");
});

test("no room for one more key: who is to be excluded waits, and nothing is noted by halves", async (t) => {
	const x = await bench(t, 1);
	requestRenewal(x.k, { out: [peer(9)] });
	for (let i = 0; i < MAX_RENEWAL_KEYS - 2; i++, x.now += 60_000) requestRenewal(x.k, {});
	assert.throws(() => requestRenewal(x.k, { later: true, out: [peer(7)], back: [peer(9)] }), (e: unknown) => isCallError(e, CODE.tooMany));
	assert.deepEqual([todoOf(x), outOf(x, 9)], [["done"], true]);
	assert.deepEqual(requestRenewal(x.k, { later: true, out: [peer(8)] }), { from: null, also: [] });
	assert.deepEqual([todoOf(x), outOf(x, 8)], [["done", "wait"], false]);
	// what cannot be saved is not done later either: the caller has heard that it failed
	rmSync(join(x.dir, KEY_TODO_FILE));
	mkdirSync(join(x.dir, KEY_TODO_FILE));
	assert.throws(() => requestRenewal(x.k, { later: true, out: [peer(7)], back: [peer(8)] }));
	rmSync(join(x.dir, KEY_TODO_FILE), { recursive: true });
	assert.deepEqual(x.k.trust.setup.keyTodo.peers.map((p) => [toHex(p.peer), p.state]), [[toHex(peer(9)), "done"], [toHex(peer(8)), "wait"]]);
	x.now += KEY_RENEW_EVERY_MS + KEY_RENEW_SPREAD_MS;
	keyDuty(x.k);
	assert.deepEqual([todoOf(x), outOf(x, 8)], [["done", "done"], true]);
});

test("later, and the renewal that follows fails: nobody waits, the caller has heard that it failed", async (t) => {
	const x = await bench(t, 1);
	requestRenewal(x.k, { out: [peer(8)] });
	x.now += RENEWAL_SPREAD_MS;
	mkdirSync(join(x.dir, "invites"), { recursive: true });
	writeFileSync(join(x.dir, "invites", "devices"), "broken");
	assert.throws(() => requestRenewal(x.k, { later: true, out: [peer(9)], back: [peer(8)] }), refused(/cannot be read/));
	assert.deepEqual([x.told, todoOf(x), status(x)["waiting"]], [1, ["done"], []]);
	rmSync(join(x.dir, "invites", "devices"));
	requestRenewal(x.k, { fast: true });
	assert.deepEqual([outOf(x, 8), outOf(x, 9)], [true, false]);
	// whoever was waiting before still does, although the request that failed would have taken them out
	requestRenewal(x.k, { later: true, out: [peer(7)] });
	writeFileSync(join(x.dir, "invites", "devices"), "broken");
	assert.throws(() => requestRenewal(x.k, { later: true, back: [peer(7), peer(8)] }), refused(/cannot be read/));
	assert.deepEqual([todoOf(x), (status(x)["waiting"] as Array<{ peer: PeerId }>).map((w) => w.peer)], [["done", "wait"], [peer(7)]]);
});

test("the node ended before renewals.key was written, or the file is gone: who was excluded is excluded once more", async (t) => {
	const x = await bench(t, 1);
	requestRenewal(x.k, { out: Array.from({ length: MAX_RENEWAL_MARKS }, () => peer(7)) }); // the same one counts once
	requestRenewal(x.k, { out: [peer(8)] });
	requestRenewal(x.k, { back: [peer(8)] });
	assert.deepEqual([(status(x)["out"] as Value[]).length, todoOf(x)], [1, ["done"]]);
	// the same folder without the ring
	const y: Bench = { ...x, told: 0 };
	const setup = await nodeFromConfig(await loadNodeConfig(join(x.dir, "node.json")), () => y.now);
	y.k = createKeyRenew({ trust: { ...x.k.trust, setup }, changed: () => y.told++, part: 0.5 });
	assert.equal(outOf(y, 7), false);
	keyDuty(y.k);
	assert.deepEqual([y.told, outOf(y, 7), outOf(y, 8), todoOf(y)], [1, true, false, ["done"]]);
	keyDuty(y.k);
	assert.equal(y.told, 1, "once");
	// what the ring has dropped after its time does not come back
	y.now += RENEWAL_MARK_KEEP_MS - 3_600_000;
	keyDuty(y.k);
	assert.deepEqual(todoOf(y), ["done"]);
	y.now += DAY;
	keyDuty(y.k);
	assert.deepEqual(todoOf(y), []);
});

test("a renewal from the future: the status says until when nothing else is possible, and nothing is renewed by itself", async (t) => {
	const x = await bench(t, 1);
	x.now += 3 * DAY;
	requestRenewal(x.k, {});
	assert.equal("future" in status(x), false);
	// the clock is set right again
	x.now -= 3 * DAY;
	assert.equal(status(x)["future"], x.now + 3 * DAY);
	assert.throws(() => requestRenewal(x.k, { out: [peer(9)] }), refused(/from the future/));
	assert.deepEqual([x.told, todoOf(x)], [1, []]);
	putKeyTodo(x.k.trust.setup.keyTodo, { peer: peer(9), since: x.now - 60 * DAY, state: "wait" });
	keyDuty(x.k);
	assert.deepEqual([x.told, outOf(x, 9)], [1, false]);
	x.now += 3 * DAY;
	requestRenewal(x.k, { out: [peer(9)] });
	assert.deepEqual([x.told, outOf(x, 9), "future" in status(x)], [2, true, false]);
});

test("the answer names the other devices of somebody excluded, as far as this node knows them", async (t) => {
	const x = await bench(t, 1, { devices: [2] });
	const n = x.k.trust.setup;
	const contact = async (inviter: number, devices: number[], lost: number[] = []) => {
		const b = await issueToken(deviceRoot(inviter), { holder: peer(1), rights: ["echo"], expires: new Date(T0 + 90 * DAY) });
		n.held.push(b);
		mkdirSync(join(x.dir, "held"), { recursive: true });
		saveHeldFrom(join(x.dir, "held"), tokenRef(b.token), { peer: peer(inviter), at: 1, devices: devices.map(peer), lost: lost.map(peer) });
	};
	await contact(3, [4, 5, 6, 2, 1], [6]); // the own ones are never named
	await contact(7, [8]);
	const also = (c: KeyRenewRequest) => requestRenewal(x.k, c).also.map((p) => [1, 2, 3, 4, 5, 6, 7, 8].find((b) => toHex(peer(b)) === toHex(p)));
	assert.deepEqual(also({ out: [peer(9)] }), []);
	assert.deepEqual(also({ out: [peer(3)], later: true }), [4, 5]);
	assert.deepEqual(also({ out: [peer(3), peer(4)] }), [5]);
	assert.deepEqual(also({ out: [peer(5), peer(8)] }), [7], "who is excluded already is not named");
	assert.deepEqual(also({ back: [peer(5)] }), []);
});

test("a list of devices that cannot be read: no new key, no signing with every look, made up for later", async (t) => {
	const x = await bench(t, 1, { devices: [2, 3] });
	requestRenewal(x.k, {});
	const list = join(x.dir, "invites", "devices");
	writeFileSync(list, "broken");
	assert.throws(() => deviceLost(x.k, peer(3), true), refused(/cannot be read/));
	assert.throws(() => requestRenewal(x.k, { out: [peer(9)] }), refused(/cannot be read/));
	assert.throws(() => followsInviter(x.k.trust.setup, peer(9)), refused(/cannot be read/), "with own devices it follows nobody");
	for (let i = 0; i < 3; i++) keyDuty(x.k);
	assert.deepEqual([x.told, ringOf(x).renewals.length, todoOf(x)], [1, 1, ["soon"]]);
	saveInviteDevices(x.dir, { devices: [device(2), device(3, true)], gone: [] });
	x.now += KEY_RENEW_LOST_MS;
	keyDuty(x.k);
	assert.deepEqual([x.told, outOf(x, 3), isExcluded(ringOf(x), deviceRoot(3).rootId), todoOf(x)], [2, true, true, ["done"]]);
});

test("a lost device readmitted by one that did not know of the loss is excluded again", async (t) => {
	const x = await bench(t, 1, { devices: [2, 3] });
	saveInviteDevices(x.dir, { devices: [device(2), device(3, true)], gone: [] });
	deviceLost(x.k, peer(3), true);
	const { entry, key } = makeRenewal(ringOf(x), { root: deviceRoot(2) }, x.now, { back: [peer(3), deviceRoot(3).rootId] });
	assert.equal(takeRenewal(ringOf(x), entry, [key], x.now, (r, e) => trustsRenewal(x.k.trust, peer(2), r, e)), "ok");
	assert.equal(outOf(x, 3), false);
	keyDuty(x.k);
	x.now += KEY_RENEW_LOST_MS;
	keyDuty(x.k);
	assert.deepEqual([x.told, outOf(x, 3), isExcluded(ringOf(x), deviceRoot(3).rootId)], [2, true, true]);
	keyDuty(x.k);
	assert.equal(x.told, 2, "once");
});

test("a new key counts although the list of the excluded cannot be saved", async (t) => {
	const x = await bench(t, 1, { devices: [2] });
	// a folder in its place cannot be replaced
	mkdirSync(join(x.dir, KEY_TODO_FILE));
	assert.throws(() => requestRenewal(x.k, { out: [peer(9)] }));
	assert.deepEqual([x.told, outOf(x, 9)], [1, true]);
	saveInviteDevices(x.dir, { devices: [device(2, true)], gone: [] });
	assert.throws(() => deviceLost(x.k, peer(2), true));
	assert.deepEqual([x.told, outOf(x, 2)], [2, true]);
});

test("a node that is excluded in a network with a root does not renew, neither on request nor by itself", async (t) => {
	const x = await bench(t, 1, { extra: { roots: [rootIdText(root.rootId)], invite: undefined } });
	const n = x.k.trust.setup;
	n.held.push(await issueToken(root, { holder: peer(1), rights: ["node.key.renew"], expires: new Date(T0 + 120 * DAY) }));
	requestRenewal(x.k, { out: [peer(9)] });
	const say = (c: object) => {
		const { entry, key } = makeRenewal(ringOf(x), { root }, x.now, c);
		assert.equal(takeRenewal(ringOf(x), entry, [key], x.now, (r, e) => trustsRenewal(x.k.trust, undefined, r, e)), "ok");
	};
	x.now += DAY;
	say({ out: [peer(1)] });
	const told = x.told;
	assert.throws(() => requestRenewal(x.k, { out: [peer(8)] }), refused(/excluded itself/));
	putKeyTodo(n.keyTodo, { peer: peer(8), since: x.now, state: "wait" });
	for (const wait of [0, 30 * DAY, 30 * DAY]) {
		x.now += wait;
		keyDuty(x.k);
	}
	assert.deepEqual([x.told, outOf(x, 1), outOf(x, 8), outOf(x, 9)], [told, true, false, true]);
	say({ back: [peer(1)] });
	x.now += KEY_RENEW_EVERY_MS + KEY_RENEW_SPREAD_MS;
	keyDuty(x.k);
	assert.deepEqual([outOf(x, 1), outOf(x, 8), outOf(x, 9)], [false, true, true]);
});

test("whoever is named is readmitted, also if only others have heard of the exclusion", async (t) => {
	const [x, y] = [await bench(t, 1), await bench(t, 2)];
	const { entry, key } = makeRenewal(ringOf(y), { root: deviceRoot(3) }, T0, { out: [peer(9)] });
	assert.equal(takeRenewal(ringOf(y), entry, [key], T0, () => true), "ok");
	x.now += DAY;
	requestRenewal(x.k, { back: [peer(9)] });
	for (const e of ringOf(x).renewals) assert.equal(takeRenewal(ringOf(y), e.entry, keysOf(ringOf(x)), x.now, () => true), "ok");
	assert.equal(outOf(y, 9), false);
});

test("too many at once are refused, and nothing is noted", async (t) => {
	const x = await bench(t, 1);
	const many = (n: number) => Array.from({ length: n }, (_, i) => Uint8Array.from([...peer(9).subarray(0, 32), i >> 8, i & 255]));
	assert.throws(() => requestRenewal(x.k, { out: many(999), back: [peer(8)] }), /at most 999/);
	assert.deepEqual([ringOf(x).renewals.length, x.k.trust.setup.keyTodo.peers.length], [0, 0]);
	requestRenewal(x.k, { out: many(999) });
	assert.equal(ringOf(x).renewals[0]!.renewal.marks.length, 999);
});

test("an honest node renews what a thief has readmitted in advance: the exclusion that follows stays", async (t) => {
	const strict = { roots: [rootIdText(root.rootId)], invite: undefined };
	const right = (b: number) => issueToken(root, { holder: peer(b), rights: ["node.key.renew"], expires: new Date(T0 + 60 * DAY) });
	const people = [await bench(t, 1, { devices: [2, 3] }), await bench(t, 2, { devices: [1, 3] })];
	const real = (x: Bench, b: number) => ({ ...device(b), rootId: x.k.trust.setup.inviteRoot!.rootId });
	saveInviteDevices(people[0]!.dir, { devices: [real(people[1]!, 2), device(3)], gone: [] });
	saveInviteDevices(people[1]!.dir, { devices: [real(people[0]!, 1), device(3)], gone: [] });
	const servers = [await bench(t, 1, { extra: strict }), await bench(t, 2, { extra: strict })];
	for (const [i, x] of servers.entries()) x.k.trust.setup.held.push(await right(i + 1));
	const signers = [{ root: deviceRoot(3) }, { identity: id(3), token: await right(3) }];
	for (const [i, [a, b]] of ([people, servers] as Array<[Bench, Bench]>).entries()) {
		// 3 is stolen: with a time a little ahead it readmits itself, and b renews before it hears of the loss
		const early = makeRenewal(ringOf(b), signers[i]!, T0 + 4 * 60_000, { back: [peer(3), deviceRoot(3).rootId] });
		assert.equal(takeRenewal(ringOf(b), early.entry, [early.key], T0, (r, e) => trustsRenewal(b.k.trust, peer(3), r, e)), "ok");
		b.now += 10_000;
		requestRenewal(b.k, { out: [peer(9)] });
		a.now += 60_000;
		b.now = a.now;
		if (i === 0) {
			saveInviteDevices(a.dir, { devices: [real(b, 2), device(3, true)], gone: [] });
			deviceLost(a.k, peer(3), true);
		} else requestRenewal(a.k, { fast: true, out: [peer(3)] });
		for (const [x, y] of [[a, b], [b, a]] as const) assert.ok(tell(x, y).includes("ok"));
		for (const x of [a, b]) assert.deepEqual([outOf(x, 3), outOf(x, 9)], [true, true]);
	}
});
