// Several keys of one network at the same time (SPEC 2.6): the handshake, the search in the LAN,
// invitations and what somebody with a replaced key no longer gets. Same cases in
// go/node_keys_test.go and rust/tests/node_keys.rs.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAccess } from "./access.ts";
import { createAdmin } from "./admin.ts";
import { createAuthorizer } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { loadNodeConfig } from "./config-load.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { adminInviteMethods } from "./invite-admin.ts";
import { createInvite } from "./invite-create.ts";
import { parseInvite } from "./invite.ts";
import { ipBytes, findMdns, netKey, serveMdns } from "./mdns.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { activeKey, announceKeys, networkKeys, type NodeKeys, searchKeys, SWITCH_CLOCK_MS } from "./node-keys.ts";
import { nodeFromConfig } from "./node.ts";
import { createKeyRing, makeRenewal, RENEWAL_FAST_MS, RENEWAL_GRACE_MS, RENEWAL_SPREAD_MS, RENEWALS_FILE, type RenewalChange, saveKeyRing, takeRenewal, type KeyRing } from "./renewals.ts";
import { createRoot } from "./roots.ts";
import { guestFrom } from "./rpc-access.ts";
import { closeRpc, createService, isCallError, serveRpc } from "./rpc.ts";
import { acceptInvite, runNode } from "./run.ts";
import { acceptHello, connectHello, connectHelloOnce, type SecureConn } from "./transport.ts";
import type { HandshakeConfig } from "./noise.ts";

const T0 = Date.UTC(2026, 11, 25, 12);
const DAY = 86_400_000;
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(90), "classic");
const peer = (b: number, profile: Profile = "classic") => createIdentity(seed(b), profile).peerId;
const local = { features: 0n, manifestHash: new Uint8Array(16), tokenRefs: [] };

/** Renews the key of `r` at `now` to `key`; the same note counts for all rings in `more`. */
function renew(key: string, now: number, c: RenewalChange, ...rings: KeyRing[]): void {
	const m = makeRenewal(rings[0]!, { root }, now, c, key);
	for (const r of rings) assert.equal(takeRenewal(r, m.entry, [key], now, () => true), "ok");
}

const config = (b: number, k: NodeKeys, profile: Profile = "classic"): HandshakeConfig => ({ profile, appKey: k.ring.start, net: networkKeys(k), seed: seed(b) });

/** A listener with the keys `k`: its port, and the connections it accepted or why not. */
async function listen(t: TestContext, hs: HandshakeConfig): Promise<{ port: number; got: Array<SecureConn | Error>; tried: () => number }> {
	const got: Array<SecureConn | Error> = [];
	let tried = 0;
	const server = createServer((s) => {
		tried++;
		acceptHello(s, { handshake: hs, failureDelayMs: 0 }, local).then((c) => got.push(c), (e: Error) => got.push(e));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of got) if (!(c instanceof Error)) c.socket.destroy();
		server.close();
	});
	return { port: (server.address() as AddressInfo).port, got, tried: () => tried };
}

for (const profile of ["classic", "pq"] as const) {
	test(`a device that was away finds the node with the old key and the other way round (${profile})`, async (t) => {
		let now = T0;
		const clock = () => now;
		const fresh: NodeKeys = { ring: createKeyRing("one"), now: clock };
		const away: NodeKeys = { ring: createKeyRing("one"), now: clock };
		renew("two", T0, {}, fresh.ring);
		const a = await listen(t, config(1, fresh, profile));
		const b = await listen(t, config(2, away, profile));
		const dial = async (from: number, k: NodeKeys, to: { port: number }, remote: number) => {
			const c = await connectHello({ host: "127.0.0.1", port: to.port }, { ...config(from, k, profile), remote: peer(remote, profile) }, local);
			t.after(() => c.socket.destroy());
			return c;
		};
		// before the switch both use the old one
		assert.equal((await dial(2, away, a, 1)).oldKey, false);
		now = T0 + RENEWAL_SPREAD_MS;
		assert.equal(activeKey(fresh), "two");
		const before = b.tried();
		// the node that knows more accepts the old key and tries it when dialing
		assert.equal((await dial(2, away, a, 1)).oldKey, false, "the one who was away does not know better");
		const c = await dial(1, fresh, b, 2);
		assert.equal(c.oldKey, true);
		assert.ok(b.tried() > before + 1, "first the new key, then the old one");
		assert.equal((a.got.at(-1) as SecureConn).oldKey, true);
		// 90 days after the switch the old key opens nothing any more
		now = T0 + RENEWAL_SPREAD_MS + RENEWAL_GRACE_MS;
		await assert.rejects(dial(2, away, a, 1), (e) => isAlligatorError(e, "handshake"));
		await assert.rejects(dial(1, fresh, b, 2), (e) => isAlligatorError(e, "handshake"));
	});
}

test("a node whose clock is behind already accepts the next key; an unknown one never", async (t) => {
	const ahead: NodeKeys = { ring: createKeyRing("one"), now: () => T0 + RENEWAL_FAST_MS };
	const behind: NodeKeys = { ring: createKeyRing("one"), now: () => T0 + RENEWAL_FAST_MS - 60_000 };
	renew("two", T0, { fast: true }, ahead.ring, behind.ring);
	assert.equal(activeKey(behind), "one");
	const b = await listen(t, config(2, behind));
	const to = { host: "127.0.0.1", port: b.port };
	const c = await connectHelloOnce(to, { ...config(1, ahead), remote: peer(2) }, local);
	c.socket.destroy();
	assert.equal((b.got[0] as SecureConn).oldKey, false, "a key to come is not an old one");
	await assert.rejects(connectHello(to, { profile: "classic", appKey: "three", seed: seed(1), remote: peer(2) }, local), (e) => isAlligatorError(e, "handshake"));
	assert.ok(isAlligatorError(b.got[1], "handshake"));
});

test("an excluded device gets no connection, with whatever key, and is not dialed (GS)", async (t) => {
	const k: NodeKeys = { ring: createKeyRing("one"), now: () => T0 };
	const a = await listen(t, config(1, k));
	const to = { host: "127.0.0.1", port: a.port };
	const thief = (appKey: string) => connectHello(to, { profile: "classic", appKey, seed: seed(3), remote: peer(1) }, local);
	(await thief("one")).socket.destroy();
	renew("two", T0, { fast: true, out: [peer(3)] }, k.ring);
	// at once, not only from the switch on; the same silence as with a wrong key
	for (const key of ["one", "two"]) await assert.rejects(thief(key), (e) => isAlligatorError(e, "handshake"), key);
	const tried = a.tried();
	for (const f of [connectHello, connectHelloOnce]) await assert.rejects(f(to, { ...config(1, k), remote: peer(3) }, local), (e) => isAlligatorError(e, "excluded"));
	assert.equal(a.tried(), tried);
	// the others are not affected, and somebody who is taken back neither
	(await connectHello(to, { ...config(4, k), remote: peer(1) }, local)).socket.destroy();
	renew("three", T0 + 1, { back: [peer(3)] }, k.ring);
	(await thief("one")).socket.destroy();
});

test("with a replaced key an open node is closed and a relay takes no guests", async (t) => {
	let now = T0;
	const k: NodeKeys = { ring: createKeyRing("one"), now: () => now };
	renew("two", T0, {}, k.ring);
	const a = await listen(t, config(1, k));
	const service = createService([
		{ name: "echo", id: 601, handler: (c) => c.args[0]! },
		{ name: "guests", id: 600, guests: true, handler: () => "in" },
	]);
	const access = createAccess(await createAuthorizer({ profile: "classic", node: peer(1), roots: [root.rootId] }), { mode: "open" });
	const connect = async (appKey: string) => {
		const sc = await connectHello({ host: "127.0.0.1", port: a.port }, { profile: "classic", appKey, seed: seed(5), remote: peer(1) }, local);
		const c = serveRpc(sc, undefined, {});
		const s = serveRpc(a.got.at(-1) as SecureConn, service, { access });
		t.after(() => (closeRpc(c), closeRpc(s)));
		return { c, s };
	};
	const may = async (appKey: string) => {
		const { s } = await connect(appKey);
		return [s.admitted, guestFrom(s, 600) !== undefined];
	};
	assert.deepEqual(await may("one"), [true, true], "until the switch");
	now = T0 + RENEWAL_SPREAD_MS;
	assert.deepEqual(await may("one"), [false, false]);
	assert.deepEqual(await may("two"), [true, true]);
});

test("around a switch a node is found in the LAN under both keys", async (t) => {
	let now = T0;
	const k: NodeKeys = { ring: createKeyRing("one"), now: () => now };
	renew("two", T0, {}, k.ring);
	const hex = (l: Uint8Array[]) => l.map(toHex);
	const [one, two] = ["one", "two"].map(netKey) as [Uint8Array, Uint8Array];
	const at = T0 + RENEWAL_SPREAD_MS;
	const r = await serveMdns({ kNets: () => announceKeys(k, SWITCH_CLOCK_MS, SWITCH_CLOCK_MS), peer: peer(1), tcpPort: 4100, ips: () => [ipBytes("192.168.1.9")!], bind: { host: "127.0.0.1", port: 0 } });
	t.after(() => r.close());
	// until the first answer; it waits long only for one that must come (PLANUNG CI43)
	const found = async (kNet: Uint8Array, comes: boolean) => {
		const end = new AbortController();
		return (await findMdns({ kNet, peer: peer(1), to: { host: "127.0.0.1", port: r.port }, timeoutMs: comes ? 20_000 : 300, signal: end.signal, found: () => end.abort() })).length > 0;
	};
	const cases: Array<[number, Uint8Array[], boolean, boolean]> = [
		[at - SWITCH_CLOCK_MS - 1, [one], true, false],
		[at - SWITCH_CLOCK_MS, [one, two], true, true],
		[at, [two, one], true, true],
		[at + SWITCH_CLOCK_MS - 1, [two, one], true, true],
		[at + SWITCH_CLOCK_MS, [two], false, true],
	];
	for (const [time, keys, old, next] of cases) {
		now = time;
		assert.deepEqual(hex(announceKeys(k, SWITCH_CLOCK_MS, SWITCH_CLOCK_MS)), hex(keys), `${time - at}`);
		assert.deepEqual([await found(one, old), await found(two, next)], [old, next], `${time - at}`);
	}
	// searching where a question tells nobody anything: the active key, then the older ones that count
	assert.deepEqual(hex(searchKeys(k, 2)), hex([two, one]));
	now = at + RENEWAL_GRACE_MS;
	assert.deepEqual(hex(searchKeys(k, 2)), hex([two]));
});

test("invitations name the key that applies; who knows it or an older one that still counts is in the same network", async (t) => {
	// renewed 8 days ago, so the new key took over yesterday
	const renewed = createKeyRing("one");
	renew("two", Date.now() - 8 * DAY, {}, renewed);
	const node = async (b: number, ring?: KeyRing) => {
		const dir = mkdtempSync(join(tmpdir(), "alligator-keys-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		writeFileSync(join(dir, "node.seed"), toHex(seed(b)));
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [], invite: { groups: ["visitors"] } }));
		if (ring) saveKeyRing(join(dir, RENEWALS_FILE), ring);
		const n = await runNode(join(dir, "node.json"));
		t.after(() => n.close());
		return { n, dir };
	};
	const a = await node(1, renewed);
	const setup = await nodeFromConfig(await loadNodeConfig(join(a.dir, "node.json")));
	const create = adminInviteMethods(setup, createAdmin({ peerId: setup.identity.peerId, profile: "classic", level: 0 })).find((m) => m.name === "admin.invites.create")!;
	const made = (await create.handler!({ args: [{ groups: ["visitors"], net: true }] } as never, new AbortController().signal)) as { text: string };
	assert.equal(parseInvite(made.text).net, "two");
	const at = parseMultiaddr(`/ip4/127.0.0.1/tcp/${a.n.addresses[0]!.split(":").at(-1)}`);
	const invite = (net?: string) => createInvite(a.dir, { groups: ["visitors"], confirm: false }, a.n.peerId, net ?? "", [at], { groups: ["visitors"], net: net !== undefined }, Math.floor(Date.now() / 1000)).text;
	const knows = await node(2, renewed);
	const away = await node(3);
	for (const net of ["one", "two"]) assert.ok((await acceptInvite(knows.n, invite(net))).conn, net);
	// away for long: a key it never heard of is another network, the old one still opens the handshake
	await assert.rejects(acceptInvite(away.n, invite("two")), (e) => isCallError(e) && e.callMessage === "invitation for another network");
	assert.equal(existsSync(join(away.dir, RENEWALS_FILE)), false);
	assert.ok((await acceptInvite(away.n, invite())).conn);
	// from now on it follows the node that invited it, which hands it the new key
	for (let i = 0; i < 300 && !existsSync(join(away.dir, RENEWALS_FILE)); i++) await new Promise((r) => setTimeout(r, 10));
	for (const net of ["one", "two"]) assert.ok((await acceptInvite(away.n, invite(net))).conn, net);
});

test("a node reads renewals.key; a broken file stops the start", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-keys-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "node.json");
	writeFileSync(join(dir, "node.seed"), toHex(seed(1)));
	writeFileSync(path, JSON.stringify({ v: 1, seed: "node.seed", appKey: "one", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, roots: [] }));
	const active = async (now: number) => activeKey((await nodeFromConfig(await loadNodeConfig(path), () => now)).keys);
	assert.equal(await active(T0 + 30 * DAY), "one");
	const ring = createKeyRing("one");
	renew("two", T0, {}, ring);
	saveKeyRing(join(dir, RENEWALS_FILE), ring);
	assert.equal(await active(T0), "one");
	assert.equal(await active(T0 + 30 * DAY), "two");
	writeFileSync(join(dir, RENEWALS_FILE), "nonsense");
	await assert.rejects(loadNodeConfig(path), /renewals\.key is broken/);
});
