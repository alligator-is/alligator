/**
 * Confirmation and counter-invitation (PLANUNG step 4c.5, EL14, EL15, IC1–IC8): `onInvite`,
 * `admin.invites.pending` and `.confirm`, timeout, `back` with the bit mutual.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundleValue } from "./access.ts";
import { createAdmin, trackConn } from "./admin.ts";
import { readAudit } from "./audit.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { INVITE_MUTUAL, inviteId, parseInvite } from "./invite.ts";
import { adminInviteMethods, createInvite, createInviteHook, INVITE_DIR, INVITE_REFUSED, type InvitePending, issueInviteToken, loadInviteRecords } from "./invites.ts";
import { serveNode } from "./limits.ts";
import { METHOD } from "./manifest.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { nodeFromConfig, saveHeld } from "./node.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, CODE, createService, invoke, invokeName, isCallError, type RpcConn, serveRpc, type ServiceMethod } from "./rpc.ts";
import { acceptInvite, runNode } from "./run.ts";
import { connectHello, type Address } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const nowS = () => Math.floor(Date.now() / 1000);
const fail = (e: unknown) => (isCallError(e) ? (e.callMessage ? `${e.callCode} ${e.callMessage}` : `${e.callCode}`) : String(e));
const refused = `${CODE.forbidden} ${INVITE_REFUSED}`;
const methods: ServiceMethod[] = [
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{ name: "secret", id: 9, handler: () => "secret" },
];

/** A node folder with `invite` (group visitors may call echo). */
function nodeDir(t: T, b: number, profile: Profile = "classic", extra: { [key: string]: unknown } = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-confirm-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), toHex(seed(b)) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "echo");\n');
	const json = { v: 1, seed: "node.seed", appKey: "test", profile, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, access: "access.datalog", limits: { datalogTimeMs: 1000 }, invite: { groups: ["visitors"] }, ...extra };
	writeFileSync(join(dir, "node.json"), JSON.stringify(json));
	return dir;
}

/** Writes an invitation into A's folder (as admin.invites.create does) and returns its text. */
function invite(dir: string, peer: Uint8Array, addr: string, o: { confirm?: boolean; mutual?: boolean; label?: string; uses?: number } = {}): string {
	const ma = parseMultiaddr(`/ip4/127.0.0.1/tcp/${addr.split(":").at(-1)}`);
	return createInvite(dir, { groups: ["visitors"], confirm: false }, peer, "test", [ma], { groups: ["visitors"], ...o }, nowS()).text;
}

async function raw(t: T, address: Address, remote: Uint8Array, s: number): Promise<RpcConn> {
	const sc = await connectHello(address, { profile: "classic", appKey: "test", seed: seed(s), remote }, { features: 0n, tokenRefs: [] });
	const c = serveRpc(sc, createService([]), {});
	t.after(() => closeRpc(c));
	return c;
}

const outcome = (p: Promise<unknown>) =>
	p.then(
		() => "ok",
		(e) => fail(e),
	);

test("confirmation by onInvite: A sees peer and groups, no gives 403 (EL14)", async (t) => {
	const aDir = nodeDir(t, 1);
	const bDir = nodeDir(t, 2);
	const seen: InvitePending[] = [];
	const a = await runNode(join(aDir, "node.json"), {
		methods,
		onInvite: (p) => {
			seen.push(p);
			return p.label === "ja";
		},
	});
	t.after(() => void a.close());
	const b = await runNode(join(bDir, "node.json"));
	t.after(() => void b.close());

	const text = invite(aDir, a.peerId, a.addresses[0]!, { confirm: true, label: "ja" });
	const r = await acceptInvite(b, text);
	assert.equal(seen.length, 1);
	assert.deepEqual(seen[0]!.peer, b.peerId);
	assert.deepEqual(seen[0]!.groups, ["visitors"]);
	assert.equal(await invokeName(r.conn, "echo", ["hi"]), "hi");
	// B again: no second question
	await acceptInvite(b, text);
	assert.equal(seen.length, 1);

	const no = invite(aDir, a.peerId, a.addresses[0]!, { confirm: true, label: "nein" });
	assert.equal(await outcome(acceptInvite(b, no)), refused);
	assert.equal(loadInviteRecords(aDir).find((x) => x.label === "nein")!.uses, 1, "a refusal uses nothing");
});

test("a human takes long to confirm: the tokens of the inviting node count here all the same (8.7, PLANUNG GZ14)", async (t) => {
	const root = createRoot(seed(90), "classic");
	const aDir = nodeDir(t, 1);
	// the node waits three times this long for tokens: it has given up before the confirmation
	const bDir = nodeDir(t, 2, "classic", { roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000, admissionS: 1 } });
	mkdirSync(join(aDir, "held"));
	saveHeld(join(aDir, "held"), await issueToken(root, { holder: createIdentity(seed(1), "classic").peerId, rights: ["echo"], expires: new Date(Date.now() + 3_600_000) }));
	const a = await runNode(join(aDir, "node.json"), { methods, onInvite: () => new Promise((r) => setTimeout(() => r(true), 3300)) });
	t.after(() => void a.close());
	const b = await runNode(join(bDir, "node.json"), { methods });
	t.after(() => void b.close());
	await acceptInvite(b, invite(aDir, a.peerId, a.addresses[0]!, { confirm: true }));
	const back = () => outcome(invokeName(a.conns(b.peerId)[0]!, "echo", ["back"]));
	for (const end = Date.now() + 3000; (await back()) !== "ok"; await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, "still no right");
});

test("admin.invites.pending and .confirm, timeout without an answer (EL14, EL21)", async (t) => {
	const dir = nodeDir(t, 1);
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	n.rpc.invite = createInviteHook(n, { confirmMs: 400 });
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const ms = adminInviteMethods(n, admin);
	const service = createService([...methods, ...ms]);
	const conns: RpcConn[] = [];
	const server = serveNode(service, { accept: { handshake: n.handshake, failureDelayMs: 0 }, rpc: n.rpc, limits: n.limits, onConn: (c: RpcConn) => (conns.push(c), trackConn(admin, c, "in")) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	const port = (server.address() as AddressInfo).port;
	const addr = { host: "127.0.0.1", port };
	const call = (name: string, args: Value[]) => outcome(Promise.resolve().then(() => ms.find((m) => m.name === name)!.handler!({ args } as never, new AbortController().signal)));
	const pending = async () => {
		const items: Value[] = [];
		await ms.find((m) => m.name === "admin.invites.pending")!.stream!({ args: [false] } as never, undefined as never, async (v) => void items.push(v), new AbortController().signal);
		return items as Array<{ [k: string]: Value }>;
	};

	// no answer: 403 after the wait, audit declined
	const slow = parseInvite(invite(dir, n.identity.peerId, `127.0.0.1:${port}`, { confirm: true }));
	const c = await raw(t, addr, n.identity.peerId, 3);
	assert.equal(await outcome(invoke(c, METHOD.invite, [slow.code])), refused);
	const details = readAudit(n.rpc.audit!, 0).filter((e) => e.kind === "invite").map((e) => e.detail);
	assert.deepEqual(details, [`declined ${inviteId(slow.code)}`]);

	// pending shows it while it waits; confirm lets it through
	const ok = parseInvite(invite(dir, n.identity.peerId, `127.0.0.1:${port}`, { confirm: true }));
	n.rpc.invite = createInviteHook(n, { confirmMs: 10_000 });
	const d = await raw(t, addr, n.identity.peerId, 4);
	const running = outcome(invoke(d, METHOD.invite, [ok.code]));
	let items: Array<{ [k: string]: Value }> = [];
	for (let i = 0; i < 100 && items.length === 0; i++) {
		await new Promise((r) => setTimeout(r, 20));
		items = await pending();
	}
	assert.equal(items.length, 1);
	const peerD = createIdentity(seed(4), "classic").peerId;
	assert.equal(items[0]!.id, inviteId(ok.code));
	assert.deepEqual(items[0]!.peer, peerD);
	assert.deepEqual(Object.keys(items[0]!).sort(), ["groups", "id", "label", "peer", "since"]);
	assert.equal(await call("admin.invites.confirm", [inviteId(ok.code), createIdentity(seed(5), "classic").peerId, true]), `${CODE.notFound} no waiting redemption`);
	assert.equal(await call("admin.invites.confirm", ["zz", peerD, true]), `${CODE.badRequest} id must be 16 lowercase hex characters`);
	assert.equal(await call("admin.invites.confirm", [inviteId(ok.code), peerD, true]), "ok");
	assert.equal(await running, "ok");
	assert.equal(await invokeName(d, "echo", [7]), 7);
	assert.equal((await pending()).length, 0);
});

test("mutual: with back A may call the group at B; without the bit back is ignored (EL15)", async (t) => {
	for (const profile of ["classic", "pq"] as const) {
		const aDir = nodeDir(t, 1, profile);
		const bDir = nodeDir(t, 2, profile);
		const a = await runNode(join(aDir, "node.json"), { methods });
		t.after(() => void a.close());
		const b = await runNode(join(bDir, "node.json"), { methods });
		t.after(() => void b.close());

		const text = invite(aDir, a.peerId, a.addresses[0]!, { mutual: true });
		const r = await acceptInvite(b, text, { backGroups: ["visitors"] });
		assert.equal(r.back, true);
		// B keeps the counter-token in a record of its own; A has it in held/ with .root
		const backRec = loadInviteRecords(bDir);
		assert.equal(backRec.length, 1);
		assert.equal(backRec[0]!.flags, INVITE_MUTUAL);
		assert.deepEqual(backRec[0]!.redeemed[0]!.peer, a.peerId);
		assert.equal(readdirSync(join(aDir, "held")).filter((f) => f.endsWith(".root")).length, 1);
		// A calls B: the group, not more
		const addrB = b.addresses[0]!.split(":");
		// the preferred connection: B is connected to A since the redemption, a second one would go away as a duplicate (5.2)
		const conn = await a.connect(b.peerId, { addrs: [parseMultiaddr(`/ip4/${addrB[0]}/tcp/${addrB[1]}`)] });
		assert.equal(await invokeName(conn, "echo", ["back"]), "back", profile);
		assert.equal(await outcome(invokeName(conn, "secret", [])), `${CODE.forbidden}`);
		// accepting again uses the same counter-token
		await acceptInvite(b, text, { backGroups: ["visitors"] });
		assert.equal(loadInviteRecords(bDir).length, 1);

		// without the bit mutual: nothing goes back
		const plain = invite(aDir, a.peerId, a.addresses[0]!);
		const q = await acceptInvite(b, plain, { backGroups: ["visitors"] });
		assert.equal(q.back, false);
		assert.equal(loadInviteRecords(bDir).length, 1);
		// groups outside the own invite.groups
		assert.equal(await outcome(acceptInvite(b, plain, { backGroups: ["admins"] })), `${CODE.badRequest} back-groups[0]: scope`);
		// a refused redemption revokes a new counter-token
		const used = invite(aDir, a.peerId, a.addresses[0]!, { mutual: true });
		const c = await runNode(join(nodeDir(t, 3, profile), "node.json"));
		t.after(() => void c.close());
		await acceptInvite(c, used);
		const before = loadInviteRecords(bDir).length;
		rmSync(join(bDir, INVITE_DIR), { recursive: true, force: true });
		assert.equal(await outcome(acceptInvite(b, used, { backGroups: ["visitors"] })), refused);
		assert.ok(before >= 1);
		assert.ok(!existsSync(join(bDir, INVITE_DIR)) || loadInviteRecords(bDir).length === 0, "revoked counter-token: record gone");
	}
});

test("back with a wrong holder is refused with 400, the invitation stays (EL15)", async (t) => {
	const aDir = nodeDir(t, 1);
	const bDir = nodeDir(t, 2);
	const a = await runNode(join(aDir, "node.json"), { methods });
	t.after(() => void a.close());
	const nb = await nodeFromConfig(await loadNodeConfig(join(bDir, "node.json")));
	const inv = parseInvite(invite(aDir, a.peerId, a.addresses[0]!, { mutual: true }));
	const port = Number(a.addresses[0]!.split(":").at(-1));
	const c = await raw(t, { host: "127.0.0.1", port }, a.peerId, 2);
	const issue = async (holder: Uint8Array) => bundleValue(await issueInviteToken(nb.inviteRoot!, { holder, groups: ["visitors"], node: nb.identity.peerId, validS: 3600 }, nowS()));
	const wrong = [nb.inviteRoot!.rootId, await issue(nb.identity.peerId)];
	assert.equal(await outcome(invoke(c, METHOD.invite, [inv.code, wrong])), `${CODE.badRequest} back rejected: holder`);
	assert.equal(await outcome(invoke(c, METHOD.invite, [inv.code, [new Uint8Array(3), await issue(a.peerId)]])), `${CODE.badRequest} back rejected: root`);
	assert.equal(await outcome(invoke(c, METHOD.invite, [inv.code, ["x"]])), `${CODE.badRequest} back must be [root-id, token-result]`);
	assert.equal(loadInviteRecords(aDir)[0]!.uses, 1);
	assert.equal(await outcome(invoke(c, METHOD.invite, [inv.code, [nb.inviteRoot!.rootId, await issue(a.peerId)]])), "ok");
	assert.equal(readdirSync(join(aDir, "held")).filter((f) => f.endsWith(".root")).length, 1);
});
