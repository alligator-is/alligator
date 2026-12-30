// Guests at a relay (PLANUNG 68.9, RF1–RF8; the same cases in go/guests_test.go and
// rust/tests/guests.rs): the switch, what a guest may do, its limits, the reasons a caller
// learns, and that wrong codes over a relay do not lock out a valid one.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import type { TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { isAlligatorError, RELAY_ERROR } from "./errors.ts";
import { askObserved, createGuestBook, GUEST_LIMITS, GUEST_PLACE_WAIT_MS, guestAttempt, guestEnter, openRelayed, RELAY_IDS, RELAY_REASON_MS, RELAY_REFUSED, takesGuests, type GuestLimits } from "./guests.ts";
import { FEATURE_GUESTS } from "./hello.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { parseInvite } from "./invite.ts";
import { createInvite, createInviteHook, INVITE_REFUSED, INVITE_TOO_MANY } from "./invites.ts";
import { serveNode } from "./limits.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, nodeFromConfig, saveHeld } from "./node.ts";
import { relayConnect, relayListen, relayMethods } from "./relay.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { callError, closeRpc, createService, invokeName, isCallError, openStream, serveRpc, streamRecv, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { acceptInvite, runNode, type RunningNode } from "./run.ts";
import { connectHello, HANDSHAKE_TIMEOUT_MS } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const peer = (b: number) => createIdentity(seed(b), "classic").peerId;
const root = createRoot(seed(7), "classic");
const other = createRoot(seed(8), "classic"); // no node here trusts it
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const echo: ServiceMethod = { name: "echo", id: 8, handler: (c) => c.args[0] ?? null };
const fail = (e: unknown) => (isCallError(e) ? `${e.callCode}${e.callMessage ? ` ${e.callMessage}` : ""}` : isAlligatorError(e) ? `${e.code}: ${e.message}` : String(e));
const outcome = (p: Promise<unknown>) => p.then(() => "ok", fail);

const token = async (client: number, rights: string[], by = root): Promise<TokenBundle> => (await issueToken(by, { holder: peer(client), rights, expires: new Date(Date.now() + 86_400_000) })) as TokenBundle;

/** A node folder; its limits: 1 s until the admission deadline. */
function nodeDir(t: T, own: number, json: Record<string, unknown>, held: TokenBundle[] = []): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-guests-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("chat", "echo");\n');
	for (const b of held) saveHeld(heldDir(join(dir, "node.json")), b);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], access: "access.datalog", limits: { datalogTimeMs: 1000, admissionS: 1 }, ...json }));
	return dir;
}

async function node(t: T, own: number, json: Record<string, unknown>, held: TokenBundle[] = []): Promise<RunningNode & { dir: string }> {
	const dir = nodeDir(t, own, json, held);
	const n = await runNode(join(dir, "node.json"), { methods: [echo] });
	t.after(() => n.close());
	return Object.assign(n, { dir });
}

/** Connects to a node with the tokens given; none = a stranger. */
async function dial(t: T, port: number, remote: PeerId, own: number, tokens: TokenBundle[] = []): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(own), remote }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, undefined, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

const portOf = (n: RunningNode) => Number(n.addresses[0]!.split(":").at(-1));
const relayText = (r: RunningNode) => `/ip4/127.0.0.1/tcp/${portOf(r)}/alg-relay/${r.peer}`;

/** The target (seed 31) serves echo and holds a reservation at the relay. */
async function target(t: T, port: number, relay: PeerId): Promise<void> {
	const c = await dial(t, port, relay, 31, [await token(31, ["node.relay.reserve", "node.relay.accept"])]);
	const server = serveNode(createService([echo]), { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(31) }, failureDelayMs: 0 } });
	t.after(() => void server.close());
	const ac = new AbortController();
	t.after(() => ac.abort());
	await new Promise<void>((reserved, failed) => relayListen(c, server, ac.signal, reserved).catch(failed));
}

/** Connects to the target over the relay; its calls go to the target. */
async function through(t: T, relay: RpcConn, own: number, to = 31): Promise<RpcConn> {
	const inner = serveRpc(await relayConnect(relay, { profile: "classic", appKey: "test", seed: seed(own), remote: peer(to) }, { features: 0n, tokenRefs: [] }), undefined, {});
	t.after(() => closeRpc(inner));
	return inner;
}

test("a guest connects over the relay and may do nothing else there (RF1, RF2)", async (t) => {
	const r = await node(t, 20, { relay: { serve: true, guests: true } });
	await target(t, portOf(r), r.peerId);
	// a stranger, and one whose token the relay does not know
	for (const [own, tokens] of [[32, []], [33, [await token(33, ["node.relay.connect"], other)]]] as Array<[number, TokenBundle[]]>) {
		const c = await dial(t, portOf(r), r.peerId, own, tokens);
		assert.ok(takesGuests(c), "the relay says so in its HELLO");
		assert.ok((await askObserved(c)) instanceof Uint8Array, "its own address, for hole punching");
		const inner = await through(t, c, own);
		// the admission deadline (1 s) rests while the connection runs (8.10)
		await sleep(1_500);
		assert.equal(await invokeName(inner, "echo", ["hi"]), "hi");
		// everything else waits for an admission that never comes
		const rest = [invokeName(c, "admin.status", []), openStream(c, RELAY_IDS.reserve, 2, []).then((s) => streamRecv(s)), openStream(c, RELAY_IDS.accept, 3, [1n]).then((s) => streamRecv(s))].map(outcome);
		closeRpc(inner);
		assert.deepEqual(await Promise.all(rest), ["502", "502", "502"], "closed after the rest of the deadline");
		assert.ok(c.closed);
	}
});

test("a guest in open mode, and a peer with the right is none (RF2)", async (t) => {
	const r = await node(t, 20, { mode: "open", relay: { serve: true, guests: true } });
	await target(t, portOf(r), r.peerId);
	const c = await dial(t, portOf(r), r.peerId, 32);
	assert.equal(await invokeName(await through(t, c, 32), "echo", ["hi"]), "hi");
	assert.equal(await outcome(openStream(c, RELAY_IDS.reserve, 2, []).then((s) => streamRecv(s))), "403");
	// more attempts than a guest has in a minute
	const own = await dial(t, portOf(r), r.peerId, 33, [await token(33, ["node.relay.connect"])]);
	for (let i = 0; i < GUEST_LIMITS.perMinute + 2; i++) {
		assert.equal(await outcome(openRelayed(own, peer(99)).then((s) => streamRecv(s))), "503 no reservation");
	}
	// the stranger has used one attempt; every further one counts, also without a reservation (RF8)
	const got = [];
	for (let i = 0; i < GUEST_LIMITS.perMinute; i++) got.push(await outcome(openRelayed(c, peer(99)).then((s) => streamRecv(s))));
	assert.deepEqual(got, [...Array(GUEST_LIMITS.perMinute - 1).fill("503 no reservation"), "429 guests"]);
	assert.equal(await outcome(relayConnect(c, { profile: "classic", appKey: "test", seed: seed(32), remote: peer(31) }, { features: 0n, tokenRefs: [] })), `${RELAY_ERROR}: ${RELAY_REFUSED.busy}`);
});

/** A relay with its own limits for guests; gives its port. */
async function limited(t: T, limits: Partial<GuestLimits>): Promise<number> {
	const n = await nodeFromConfig(await loadNodeConfig(join(nodeDir(t, 20, {}), "node.json")));
	const server = serveNode(createService(relayMethods({ guests: true, limits })), { accept: { handshake: n.handshake, failureDelayMs: 0 }, rpc: n.rpc, limits: n.limits, hello: { features: FEATURE_GUESTS, tokenRefs: [] } });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	return (server.address() as AddressInfo).port;
}

/** The error with which the relay ended the last connection. */
async function ended(c: RpcConn, during: () => Promise<unknown>): Promise<string> {
	const s = [...c.out.values()].find((e) => e.st.kind === 3)!;
	await during();
	for (let i = 0; i < 100 && !s.final; i++) await sleep(20);
	return fail(s.final?.error);
}

test("a guest connection ends after its bytes and its time (RF3)", async (t) => {
	const port = await limited(t, { bytes: 60_000, ms: 1_500 });
	await target(t, port, peer(20));
	const c = await dial(t, port, peer(20), 32);
	const inner = await through(t, c, 32);
	const big = new Uint8Array(20_000);
	assert.deepEqual(await invokeName(inner, "echo", [big]), big, "within the limit, both directions together");
	assert.equal(await ended(c, () => outcome(invokeName(inner, "echo", [big]))), "429 guest limit", "bytes");
	const again = await through(t, c, 32);
	const start = Date.now();
	assert.equal(await ended(c, () => outcome(again.done)), "429 guest limit", "time");
	assert.ok(Date.now() - start < 4_000);
});

// As in profile pq after fetching the static key (PLANUNG CI40).
test("the call for the next connection may overtake the end of the last one", async (t) => {
	const port = await limited(t, { perSource: 1 });
	await target(t, port, peer(20));
	const c = await dial(t, port, peer(20), 32);
	const first = await through(t, c, 32);
	setTimeout(() => closeRpc(first), 100);
	const second = await through(t, c, 32);
	assert.equal(await invokeName(second, "echo", ["hi"]), "hi", "the relay waits a moment for the place");
	const start = performance.now();
	assert.match(await outcome(through(t, c, 32)), /relay busy/, "and only then refuses");
	const took = performance.now() - start;
	assert.ok(took >= GUEST_PLACE_WAIT_MS - 1 && took < GUEST_PLACE_WAIT_MS + 3_000, `${took}`);
});

// The relay gives the target as long as a handshake may take, so its reason comes just after the
// own deadline. The timers run by hand; nothing really waits.
test("a relay gives its reason just after the deadline, or none (RF6)", async (t) => {
	let answer = () => {}; // ends the call at the relay
	let item: Uint8Array | undefined; // what comes from the target at once
	let aborted: AbortSignal;
	let called = () => {};
	const connect: ServiceMethod = {
		name: "node.relay.connect",
		id: RELAY_IDS.connect,
		kind: 3,
		stream: async (_c, _in, out, signal) => {
			aborted = signal;
			const end = new Promise<void>((resolve) => ((answer = resolve), signal.addEventListener("abort", () => resolve())));
			if (item) await out(item);
			called();
			await end;
			throw callError(503, "not accepted");
		},
	};
	const server = serveNode(createService([connect]), { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(20) }, failureDelayMs: 0 }, hello: { features: FEATURE_GUESTS, tokenRefs: [] } });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	const c = await dial(t, (server.address() as AddressInfo).port, peer(20), 32);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const turns = async (n = 20) => {
		for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
	};
	/** Starts a setup; `done` is set once it has failed. */
	const start = async () => {
		const asked = new Promise<void>((r) => (called = r));
		const s = { done: false, text: outcome(relayConnect(c, { profile: "classic", appKey: "test", seed: seed(32), remote: peer(31) }, { features: 0n, tokenRefs: [] })) };
		void s.text.then(() => (s.done = true));
		await asked;
		return s;
	};
	const late = await start();
	t.mock.timers.tick(HANDSHAKE_TIMEOUT_MS);
	await turns();
	assert.ok(!late.done, "still waits for the reason");
	answer();
	assert.equal(await late.text, `${RELAY_ERROR}: ${RELAY_REFUSED.absent}`);
	const never = await start();
	t.mock.timers.tick(HANDSHAKE_TIMEOUT_MS);
	await turns();
	t.mock.timers.tick(RELAY_REASON_MS - 1);
	await turns();
	assert.ok(!never.done && !aborted!.aborted);
	t.mock.timers.tick(1);
	assert.equal(await never.text, "handshake: handshake failed");
	while (!aborted!.aborted) await turns(1); // the call does not stay open at the relay
	item = Uint8Array.of(0, 1, 255);
	const nonsense = await start();
	assert.match(await nonsense.text, /^handshake: /, "something came from the target: no waiting");
	while (!aborted!.aborted) await turns(1);
});

test("places for guests per source, per target and in all (RF4)", () => {
	const b = createGuestBook({ perMinute: 2, perSource: 2, perTarget: 3, total: 4 });
	assert.deepEqual([guestAttempt(b, "s", 1000), guestAttempt(b, "s", 1001), guestAttempt(b, "s", 1002), guestAttempt(b, "x", 1003)], [true, true, false, true]);
	assert.ok(guestAttempt(b, "s", 61_001), "a new minute");
	const leave = [guestEnter(b, "s1", "a")!, guestEnter(b, "s1", "a")!];
	assert.equal(guestEnter(b, "s1", "b"), undefined, "two per source");
	leave.push(guestEnter(b, "s2", "a")!);
	assert.equal(guestEnter(b, "s3", "a"), undefined, "three per target");
	leave.push(guestEnter(b, "s3", "b")!);
	assert.equal(guestEnter(b, "s4", "c"), undefined, "four in all");
	leave[0]!();
	assert.ok(guestEnter(b, "s4", "a"), "a free place");
	for (const f of leave.slice(1)) f();
	assert.deepEqual([b.total, b.open.size], [1, 3], "source, target and both");
	assert.deepEqual(GUEST_LIMITS, { bytes: 262_144, ms: 180_000, perMinute: 10, perSource: 4, perTarget: 8, total: 32 });
});

test("redeeming over a relay, with and without guests (RF1, RF6)", async (t) => {
	for (const guests of [true, false]) {
		const r = await node(t, 20, { relay: { serve: true, guests } });
		const invite = { groups: ["chat"] };
		const a = await node(t, 21, { relay: { use: [relayText(r)] }, invite }, [await token(21, ["node.relay.reserve", "node.relay.accept"])]);
		// without hole punching: a direct connection would soon replace the one over the relay (421)
		const b = await node(t, 22, { connect: { punch: false } });
		const text = (to = a.peerId) => createInvite(a.dir, { groups: ["chat"], confirm: false }, to, "test", [parseMultiaddr(relayText(r))], { groups: ["chat"] }, Math.floor(Date.now() / 1000)).text;
		// the second time within the waiting time after the first (VM8): the same reason (RF17)
		if (!guests) {
			for (const at of ["dialed", "waiting"]) assert.equal(await outcome(acceptInvite(b, text())), `503 ${RELAY_REFUSED.guests}`, at);
			continue;
		}
		for (const at of ["dialed", "waiting"]) assert.equal(await outcome(acceptInvite(b, text(peer(40)))), `503 ${RELAY_REFUSED.absent}`, `nobody with this peer ID is there, ${at}`);
		let got: Awaited<ReturnType<typeof acceptInvite>> | undefined;
		for (let i = 0; i < 4 && !got; i++) {
			// until A holds its reservation
			got = await acceptInvite(b, text()).catch(async (e) => {
				assert.equal(fail(e), `503 ${RELAY_REFUSED.absent}`);
				await sleep(1_250 * 2 ** i); // the waiting time after a failed setup is 1, 2, 4 … s, ±20 % (VM8)
				return undefined;
			});
		}
		assert.equal(await invokeName(got!.conn, "echo", ["hi"]), "hi");
	}
});

test("wrong codes lock out no valid one, and a relay has its own share (RF5, IW7)", async (t) => {
	const dir = nodeDir(t, 1, { invite: { groups: ["chat"] } });
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const hook = createInviteHook(n);
	const code = (o: { uses?: number } = {}) => parseInvite(createInvite(dir, { groups: ["chat"], confirm: false }, n.identity.peerId, "test", [parseMultiaddr("/ip4/127.0.0.1/tcp/1")], { groups: ["chat"], ...o }, Math.floor(Date.now() / 1000)).text).code;
	const redeem = (from: string, c: Uint8Array, by = 3) => outcome(Promise.resolve().then(() => hook({ peer: peer(by), from, args: [c] as Value[], signal: new AbortController().signal })));
	const [refused, braked] = [`403 ${INVITE_REFUSED}`, `429 ${INVITE_TOO_MANY}`];
	const used = code();
	assert.equal(await redeem("relay:r1", used), "ok");
	for (const from of ["relay:r1", "192.0.2.1"]) for (let i = 0; i < 5; i++) assert.equal(await redeem(from, new Uint8Array(randomBytes(16))), refused);
	for (const from of ["relay:r1", "192.0.2.1"]) assert.equal(await redeem(from, new Uint8Array(randomBytes(16))), braked, "the sixth wrong one");
	assert.equal(await redeem("relay:r1", used, 4), braked, "a used code of another peer counts as wrong");
	assert.equal(await redeem("relay:r1", used), "ok", "the same peer gets its token again");
	assert.equal(await redeem("relay:r1", code(), 4), "ok", "a valid one goes through");
	assert.equal(await redeem("192.0.2.1", code(), 4), "ok", "nor for an address: others are behind it, too (IW7)");
	// 60 attempts per minute: one relay uses up neither the share of another nor that of the node
	const many = code({ uses: 3 });
	for (let i = 0; i < 60; i++) await redeem("relay:r2", many);
	assert.equal(await redeem("relay:r2", many), braked);
	assert.equal(await redeem("relay:r3", many), "ok");
	assert.equal(await redeem("192.0.2.2", many), "ok");
});

test("a relay with guests keeps ID 59 for node.nat.observed (RF2)", async (t) => {
	const dir = nodeDir(t, 20, { relay: { serve: true, guests: true } });
	await assert.rejects(runNode(join(dir, "node.json"), { methods: [{ ...echo, id: 59 }] }), /ID 59 belongs to node.nat.observed/);
});
