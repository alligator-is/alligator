// Network change (step 4f.7, PLANUNG VM14): the rules of the watch, and what a node does on a
// change with an injected list of interfaces.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAddressBook, parseAddressRecord } from "./addrrecord.ts";
import type { TokenBundle } from "./authorizer.ts";
import { createAdmin } from "./admin.ts";
import { monotonicNow } from "./clock.ts";
import { createManager, managerClose, managerConnect, type PeerState } from "./connmgr.ts";
import { alligatorError } from "./errors.ts";
import { GOAWAY, sendGoaway } from "./goaway.ts";
import { createLookup, ownRecord } from "./lookup.ts";
import { nodeNetChanged } from "./netchange.ts";
import { createIdentity, peerIdText, type PeerId } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { createNetWatch, NET_HOLD_MAX_MS, NET_HOLD_MIN_MS, netCheck, netLost, ownAddr, sameAddrs } from "./netwatch.ts";
import { heldDir, saveHeld } from "./node.ts";
import { startRelays } from "./relayuse.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, goingAway, invokeName, lookupPeer, type RpcConn } from "./rpc.ts";
import { nodeConnect, nodeConns, nodeDial, runNode, type RunningNode, type RunOptions } from "./run.ts";
import { ticketText } from "./ticket.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;
const S = 1000;

async function node(t: T, own: number, json: Record<string, unknown>, rights: string[], opts: RunOptions = {}): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-net-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	saveHeld(heldDir(join(dir, "node.json")), (await issueToken(root, { holder: peerOf(own), rights: ["echo", ...rights], expires: EXP })) as TokenBundle);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], ...opts });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const addrOf = (n: RunningNode) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":")[1]}`);
const live = (n: RunningNode, peer: PeerId): RpcConn | undefined => nodeConns(n, peer).find((c) => !c.closed && !goingAway(c));

async function until(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) assert.fail(what);
		await sleep(10);
	}
}

test("the watch: order does not count, a flap causes nothing, the hold-off doubles, lost connections count (VM14)", () => {
	const A = ["192.0.2.1", "2001:db8::1"];
	const B = ["198.51.100.7"];
	const w = createNetWatch(A);
	let now = 1_000_000;
	const read = (l: string[], dt = 30 * S) => netCheck(w, l, (now += dt));
	// another order of the same addresses is no change
	assert.equal(read([...A].reverse()), false);
	// a flap: read once, back at the next read: nothing
	assert.equal(read(B), false);
	assert.equal(read(A), false);
	assert.equal(read(A), false);
	// a change counts once it is still there at the next read
	assert.equal(read(B), false);
	assert.equal(read(B), true);
	assert.equal(w.hold, NET_HOLD_MIN_MS);
	assert.equal(read(B), false, "acted on once");
	// another change within the hold-off waits for it, then counts once; the hold-off doubles
	assert.equal(read(A, 10 * S), false);
	assert.equal(read(A, 10 * S), false, "within 60 s");
	assert.equal(read(A, 40 * S), true);
	assert.equal(w.hold, 2 * NET_HOLD_MIN_MS);
	// a list that changes every 2.5 min for 6 h: no chain, the hold-off grows to 30 min
	let acts = 0;
	for (let i = 0; i < 720; i++) if (read(Math.floor(i / 5) % 2 ? A : B)) acts++;
	assert.equal(w.hold, NET_HOLD_MAX_MS, "at most 30 min");
	assert.ok(acts <= 16, `${acts} changes acted on in 6 h, of 144`);
	// quiet for the hold-off and 30 min more: back to 60 s
	const other = sameAddrs(w.last, A) ? B : A;
	assert.equal(read(w.last, 2 * NET_HOLD_MAX_MS), false);
	assert.equal(read(other), false);
	assert.equal(read(other), true);
	assert.equal(w.hold, NET_HOLD_MIN_MS);
	// lost connections: all of at least two within 5 s count at once, without a second read
	const v = createNetWatch(A);
	assert.equal(netLost(v, now, 0), false, "one alone says nothing");
	assert.equal(netLost(v, now + 6 * S, 1), false, "one of two");
	assert.equal(netLost(v, now + 12 * S, 0), false, "6 s apart");
	assert.equal(netLost(v, now + 13 * S, 0), true, "two within 5 s, none open");
	assert.equal(netCheck(v, A, now + 13 * S), true);
});

test("a network change ends every waiting time, reports the peer idle and asks mDNS again (VM8, VM14, VM22)", async () => {
	const states: string[] = [];
	let dials = 0;
	const mgr = createManager(peerOf(1), async () => (dials++, Promise.reject(alligatorError("unreachable", "not there"))), { onPeer: (_p, s) => states.push(s) });
	await assert.rejects(managerConnect(mgr, peerOf(2)));
	await assert.rejects(managerConnect(mgr, peerOf(2)), (e: { code?: string }) => e.code === "backoff");
	assert.equal(dials, 1, "waits without traffic");
	const identity = createIdentity(seed(1), "classic");
	const lookup = createLookup(identity, createAddressBook(), []);
	const seq0 = parseAddressRecord(ownRecord(lookup, Date.now())).seq;
	const admin = createAdmin({ peerId: identity.peerId, profile: "classic", level: 0 });
	let rechecks = 0;
	const quiet = new Map([["b", Date.now()]]);
	const done = nodeNetChanged({ mgr, lookup, admin, now: Date.now, reach: { recheck: () => rechecks++ }, mdnsQuiet: quiet });
	assert.deepEqual(done, ["record", "reach", "mdns"], "no kept peers, no punching, no pkarr, no relays");
	assert.ok(parseAddressRecord(ownRecord(lookup, Date.now())).seq > seq0, "a higher seq");
	assert.equal(rechecks, 1);
	assert.equal(quiet.size, 0, "mDNS asks again at once");
	assert.equal(states.at(-1), "idle", "no longer reported in backoff");
	await assert.rejects(managerConnect(mgr, peerOf(2)), /not there/);
	assert.equal(dials, 2, "dialed again at once");
	await managerClose(mgr);
});

test("a network change: a new record with a higher seq, the reachability, kept peers anew next to the open connection; without one nothing (VM14)", async (t) => {
	const b = await node(t, 2, {}, []);
	let ifs = ["192.0.2.1", "2001:db8::1"];
	const changes: string[][] = [];
	const a = await node(t, 3, { connect: { keep: [ticketText({ peerId: b.peerId, addrs: [addrOf(b)] })] } }, [], {
		interfaces: () => ifs,
		netTickMs: 20,
		onNetChange: (p) => changes.push(p),
	});
	await until("A keeps B", () => live(a, b.peerId) !== undefined && live(b, a.peerId) !== undefined);
	const before = live(a, b.peerId)!;
	const beforeB = live(b, a.peerId)!;
	const seqOf = async () => parseAddressRecord((await lookupPeer(live(b, a.peerId)!, a.peerId))[0]!).seq;
	const seq0 = await seqOf();
	// the same addresses in another order: no change, no new connection, no new record
	ifs = ["2001:db8::1", "192.0.2.1"];
	await sleep(300);
	assert.deepEqual(changes, []);
	assert.equal(live(a, b.peerId), before, "no new connection");
	assert.equal(await seqOf(), seq0);
	// a change: once, with only the parts that are on (no pkarr, mDNS, relays)
	ifs = ["192.0.2.9"];
	await until("A acts on the change", () => changes.length === 1);
	assert.deepEqual(changes[0], ["record", "reach", "keep", "punch"]);
	await until("a new connection to B replaces the old one (5.2)", () => live(a, b.peerId) !== undefined && live(a, b.peerId) !== before);
	await until("B uses it too", () => live(b, a.peerId) !== undefined && live(b, a.peerId) !== beforeB);
	assert.ok((await seqOf()) > seq0, "a higher seq");
	assert.equal(await invokeName(live(a, b.peerId)!, "echo", ["new"]), "new");
	// within the hold-off no second one
	ifs = ["192.0.2.10"];
	await sleep(300);
	assert.equal(changes.length, 1);
});

test("connections over TCP from an address the machine no longer has end at once, also within the hold-off, and count not as lost (NW2)", async (t) => {
	// loopback is there, 192.0.2.123 is not
	assert.ok(await ownAddr("127.0.0.1"));
	assert.ok(await ownAddr("::ffff:127.0.0.1"));
	assert.ok(!(await ownAddr("192.0.2.123")));
	const b = await node(t, 45, {}, []);
	// C only over WebSocket, which knows its own address too
	const c = await node(t, 46, { listen: ["/ip4/127.0.0.1/tcp/0/ws"] }, []);
	const wsAddr = parseMultiaddr(`/ip4/127.0.0.1/tcp/${/:(\d+)\//.exec(c.webSockets[0]!)![1]}/ws`);
	let ifs = ["192.0.2.1"];
	let gone = false;
	let ahead = 0;
	let pauses = 0;
	const changes: string[][] = [];
	const a = await node(t, 47, { connect: { keep: [ticketText({ peerId: b.peerId, addrs: [addrOf(b)] }), ticketText({ peerId: c.peerId, addrs: [wsAddr] })] } }, [], {
		interfaces: () => ifs,
		ownAddr: async (ip) => !gone || !ip.startsWith("127."),
		netTickMs: 20,
		now: () => Date.now() + ahead,
		random: () => (pauses++, 0.5), // asked for the length of each pause of the manager
		onNetChange: (p) => changes.push(p),
	});
	const both = (...not: RpcConn[]) => [b, c].every((n) => {
		const l = live(a, n.peerId);
		return l !== undefined && !not.includes(l);
	});
	await until("A keeps B and C", () => both());
	const first = [live(a, b.peerId)!, live(a, c.peerId)!];
	gone = true;
	ifs = ["192.0.2.2"];
	await until("A acts on the change", () => changes.length === 1);
	assert.ok(first.every((x) => x.closed), "closed at once");
	await until("B and C are there again", () => both(...first));
	assert.equal(pauses, 0, "without the 1 s after a loss");
	// within the hold-off: closed too, without a second change
	const second = [live(a, b.peerId)!, live(a, c.peerId)!];
	ifs = ["192.0.2.3"];
	await until("closed within the hold-off", () => second.every((x) => x.closed));
	gone = false;
	ifs = ["192.0.2.2"];
	await until("B and C are there once more", () => both(...second));
	// both closed within 5 s, but not lost: after the hold-off no change on their account
	ahead = 3 * 60 * S;
	await sleep(200);
	assert.equal(changes.length, 1);
});

test("a kept peer refused as a duplicate waits until the other side gives up the connection that is gone here (NW5)", async (t) => {
	const b = await node(t, 48, {}, []);
	const a = await node(t, 49, { connect: { keep: [ticketText({ peerId: b.peerId, addrs: [addrOf(b)] })] } }, []);
	await until("A keeps B", () => live(a, b.peerId) !== undefined && live(b, a.peerId) !== undefined);
	const first = live(a, b.peerId)!;
	const firstB = live(b, a.peerId)!;
	first.opened -= 18 * S; // as if it had been open that long: B gives it up after 20 s
	closeRpc(first);
	const other = (...not: RpcConn[]) => nodeConns(b, a.peerId).find((c) => !c.closed && !goingAway(c) && !not.includes(c));
	await until("A connects again", () => other(firstB) !== undefined);
	const second = other(firstB)!;
	sendGoaway(second, GOAWAY.duplicate);
	await until("A connects once more", () => other(firstB, second) !== undefined);
	const ms = monotonicNow() - first.opened;
	assert.ok(ms > 20_900 && ms < 30_000, `21 s after the setup of the old one: ${ms} ms`);
});

test("a wake of the relay loops counts also when it comes while a loop is busy (NW4)", async (t) => {
	let calls = 0;
	let fail = () => {};
	const relays = startRelays({
		record: { admin: { reach: { state: "unknown", addrs: [] }, relays: [{ reserved: false }] }, relays: [parseMultiaddr(`/ip4/127.0.0.1/tcp/9/alg-relay/${peerIdText(peerOf(48))}`)] } as unknown as Parameters<typeof startRelays>[0]["record"],
		server: undefined as never,
		connect: () => {
			calls++;
			return new Promise((_, reject) => (fail = () => reject(new Error("not there"))));
		},
	});
	t.after(relays.stop);
	assert.equal(calls, 1);
	relays.wake();
	fail();
	await until("tries again at once", () => calls === 2, 1000);
});

test("after a network change the node tries hole punching again at once, despite the waiting time (VM7, VM14)", async (t) => {
	const r = await node(t, 40, { relay: { serve: true } }, []);
	const relayAddr = `/ip4/127.0.0.1/tcp/${r.addresses[0]!.split(":")[1]}/alg-relay/${r.peer}`;
	const b = await node(t, 41, { relay: { use: [relayAddr] } }, ["node.relay.reserve", "node.relay.accept"]);
	// a node with A's peer ID uses up B's node.nat.punch for A (3 per minute, 12.4) ...
	const c = await node(t, 42, { connect: { punch: false } }, ["node.relay.connect"]);
	let viaRelay: RpcConn | undefined;
	for (let i = 0; i < 100 && !viaRelay; i++) viaRelay = await nodeDial(c, b.peerId, [parseMultiaddr(relayAddr)]).catch(() => sleep(50).then(() => undefined));
	assert.ok(viaRelay, "over the relay");
	for (let i = 0; i < 3; i++) await invokeName(viaRelay, "node.nat.punch", [[parseMultiaddr("/ip4/127.0.0.1/tcp/9")]]);
	closeRpc(viaRelay);
	await c.close();
	// ... so the hole punching of A fails and waits 30 min
	let ifs = ["192.0.2.1"];
	const states: PeerState[] = [];
	const changes: string[][] = [];
	const bHex = Buffer.from(b.peerId).toString("hex");
	const a = await node(t, 42, {}, ["node.relay.connect"], {
		interfaces: () => ifs,
		netTickMs: 20,
		onNetChange: (p) => changes.push(p),
		onPeer: (p, s) => void (Buffer.from(p).toString("hex") === bHex && states.push(s)),
	});
	await nodeConnect(a, b.peerId, { addrs: [parseMultiaddr(relayAddr)] });
	const punched = () => states.filter((s) => s === "punching").length;
	await until("the first hole punching ends", () => punched() === 1 && states.at(-1) === "relayed");
	await sleep(300);
	assert.equal(punched(), 1, "waits, also with the relayed connection open");
	// a network change: at once a new attempt
	ifs = ["192.0.2.2"];
	await until("A acts on the change", () => changes.length === 1);
	assert.ok(changes[0]!.includes("punch"));
	await until("a second hole punching", () => punched() === 2);
});
