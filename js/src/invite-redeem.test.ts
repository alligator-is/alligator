/**
 * Redeeming invitations (PLANUNG step 4c.4, EL9–EL12, EL16, EL18, EL19): `$invite` at A,
 * `acceptInvite` at B, admission, brakes, HELLO without code, revoke and privacy.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { adminWriteMethods, createAdmin, trackConn } from "./admin.ts";
import { readAudit } from "./audit.ts";
import { addToken } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { encodeHello } from "./hello.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { inviteId, parseInvite } from "./invite.ts";
import { adminInviteMethods, createInvite, INVITE_DIR, issueInviteToken, INVITE_REFUSED, INVITE_TOO_MANY, loadInviteRecords } from "./invites.ts";
import { serveNode } from "./limits.ts";
import { LOCAL_PIPE_PREFIX, serveLocal } from "./local.ts";
import { METHOD } from "./manifest.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { nodeFromConfig, type NodeSetup } from "./node.ts";
import { privacyDelete, privacyExport } from "./privacy.ts";
import { closeRpc, CODE, createService, invoke, invokeName, isCallError, type RpcConn, serveRpc, type ServiceMethod } from "./rpc.ts";
import { tokenText } from "./roots.ts";
import { acceptInvite, nodeConns, runNode } from "./run.ts";
import { connectHello, type Address } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const nowS = () => Math.floor(Date.now() / 1000);
const fail = (e: unknown) => (isCallError(e) ? (e.callMessage ? `${e.callCode} ${e.callMessage}` : `${e.callCode}`) : String(e));
const methods: ServiceMethod[] = [
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{ name: "secret", id: 9, handler: () => "secret" },
];

/** A node folder: A with `invite` (group visitors may call echo), B without. */
function nodeDir(t: T, b: number, profile: Profile, json: Record<string, unknown> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-redeem-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), toHex(seed(b)) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "echo");\n');
	writeFileSync(
		join(dir, "node.json"),
		JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, access: "access.datalog", limits: { datalogTimeMs: 1000 }, ...json }),
	);
	return dir;
}

/** Writes an invitation into A's folder (as admin.invites.create does) and returns its text. */
function invite(dir: string, peer: Uint8Array, addr: string, o: { uses?: number; expiresS?: number; groups?: string[]; mutual?: boolean } = {}, at = nowS()): string {
	return createInvite(dir, { groups: ["visitors"], confirm: false }, peer, "test", [parseMultiaddr(`/ip4/127.0.0.1/tcp/${addr.split(":").at(-1)}`)], { groups: o.groups ?? ["visitors"], uses: o.uses, expiresS: o.expiresS, mutual: o.mutual }, at).text;
}

/** A raw client with its own identity: connection without tokens. */
async function raw(t: T, address: Address, profile: Profile, remote: Uint8Array, s: number): Promise<RpcConn> {
	const sc = await connectHello(address, { profile, appKey: "test", seed: seed(s), remote }, { features: 0n, tokenRefs: [] });
	const c = serveRpc(sc, createService([]), {});
	t.after(() => closeRpc(c));
	return c;
}

const redeem = (c: RpcConn, code: Uint8Array) =>
	invoke(c, METHOD.invite, [code]).then(
		() => "ok",
		(e) => fail(e),
	);

for (const profile of ["classic", "pq"] as const) {
	test(`${profile}: accept an invitation, call the group, redeem again, refusals and brake (EL9–EL11, EL16)`, async (t) => {
		const aDir = nodeDir(t, 1, profile, { invite: { groups: ["visitors"] } });
		const bDir = nodeDir(t, 2, profile);
		const a = await runNode(join(aDir, "node.json"), { methods });
		t.after(() => void a.close());
		const b = await runNode(join(bDir, "node.json"));
		t.after(() => void b.close());
		const text = invite(aDir, a.peerId, a.addresses[0]!);
		const inv = parseInvite(text);
		assert.equal(inv.addrs.length, 1);

		// B accepts: in profile pq the first contact fetches the static key (no static-ek in the invite)
		const r = await acceptInvite(b, text);
		assert.deepEqual(r.peer, a.peerId);
		assert.equal(await invokeName(r.conn, "echo", ["hi"]), "hi", "admitted at once (EL12)");
		await assert.rejects(invokeName(r.conn, "secret", []), (e) => isCallError(e) && e.callCode === CODE.forbidden);
		const ref = toHex(r.ref);
		assert.ok(existsSync(join(bDir, "held", ref)));
		assert.match(readFileSync(join(bDir, "held", `${ref}.root`), "utf8"), /^b[a-z2-7]+\n$/);
		const rec = loadInviteRecords(aDir)[0]!;
		assert.equal(rec.uses, 0);
		assert.equal(rec.redeemed.length, 1);
		assert.deepEqual(rec.redeemed[0]!.peer, b.peerId);

		// B again: the same token, no new use
		const again = await acceptInvite(b, text);
		assert.equal(toHex(again.ref), ref);
		assert.equal(loadInviteRecords(aDir)[0]!.redeemed.length, 1);

		// C gets 403, as do a wrong, an expired and a deleted code: all with the same text
		const addr = { host: "127.0.0.1", port: Number(a.addresses[0]!.split(":").at(-1)) };
		const c = await raw(t, addr, profile, a.peerId, 3);
		const refused = `${CODE.forbidden} ${INVITE_REFUSED}`;
		assert.equal(await redeem(c, inv.code), refused, "used up");
		assert.equal(await redeem(c, randomBytes(16)), refused, "wrong");
		const old = parseInvite(invite(aDir, a.peerId, a.addresses[0]!, { expiresS: 60 }, nowS() - 120));
		assert.equal(await redeem(c, old.code), refused, "expired");
		const gone = parseInvite(invite(aDir, a.peerId, a.addresses[0]!));
		rmSync(join(aDir, INVITE_DIR, inviteId(gone.code)));
		assert.equal(await redeem(c, gone.code), refused, "deleted");
		assert.equal(await redeem(c, randomBytes(16)), refused, "5th failure");
		// the 6th wrong code from this IP gets 429, a valid one still goes through (IW7)
		assert.equal(await redeem(c, randomBytes(16)), `${CODE.tooMany} ${INVITE_TOO_MANY}`);
		const fresh = parseInvite(invite(aDir, a.peerId, a.addresses[0]!));
		assert.equal(await redeem(c, fresh.code), "ok");
		// arguments
		assert.equal(await invoke(c, METHOD.invite, [new Uint8Array(15)]).then(() => "ok", fail), `${CODE.badRequest} code must be 16 bytes`);
		assert.equal(await invoke(c, METHOD.invite, []).then(() => "ok", fail), `${CODE.badRequest} [code, ? back]`);
		assert.equal(await invoke(c, METHOD.invite, [new Uint8Array(40)]).then(() => "ok", fail), `${CODE.badRequest} arguments too large`);
	});
}

test("two redemptions at the same time with uses 1: exactly one wins (EL10)", async (t) => {
	const aDir = nodeDir(t, 1, "classic", { invite: { groups: ["visitors"] } });
	const a = await runNode(join(aDir, "node.json"), { methods });
	t.after(() => void a.close());
	const inv = parseInvite(invite(aDir, a.peerId, a.addresses[0]!));
	const addr = { host: "127.0.0.1", port: Number(a.addresses[0]!.split(":").at(-1)) };
	const conns = await Promise.all([3, 4, 5, 6].map((s) => raw(t, addr, "classic", a.peerId, s)));
	const results = await Promise.all(conns.map((c) => redeem(c, inv.code)));
	assert.equal(results.filter((x) => x === "ok").length, 1, results.join(", "));
	assert.equal(results.filter((x) => x === `${CODE.forbidden} ${INVITE_REFUSED}`).length, 3);
});

/** A from node.json served by hand, to wrap the hook and look at connections and audit log. */
async function serveA(t: T, dir: string) {
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const service = createService([...methods, ...adminInviteMethods(n, admin)]);
	const conns: RpcConn[] = [];
	const cfg = {
		accept: { handshake: n.handshake, failureDelayMs: 0 },
		rpc: n.rpc,
		limits: n.limits,
		onConn: (c: RpcConn) => {
			conns.push(c);
			trackConn(admin, c, "in");
		},
	};
	const server = serveNode(service, cfg);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const servers: Server[] = [server];
	t.after(() => {
		for (const c of conns) closeRpc(c);
		for (const s of servers) s.close();
	});
	const port = (server.address() as AddressInfo).port;
	return { n, admin, service, conns, cfg, servers, port, addr: { host: "127.0.0.1", port } };
}

const adminCall = (ms: ServiceMethod[], name: string, args: Value[]) => ms.find((m) => m.name === name)!.handler!({ args } as never, new AbortController().signal);

test("admission rests during $invite, the code is in no HELLO, audit, revoke and privacy (EL12, EL18, EL19)", async (t) => {
	const dir = nodeDir(t, 1, "classic", { invite: { groups: ["visitors"] }, limits: { datalogTimeMs: 1000, admissionS: 1 } });
	const s = await serveA(t, dir);
	const real = s.n.rpc.invite!;
	s.n.rpc.invite = async (q) => {
		await new Promise((r) => setTimeout(r, 1500));
		return real(q);
	};
	const inv = parseInvite(invite(dir, s.n.identity.peerId, `127.0.0.1:${s.port}`));
	const c = await raw(t, s.addr, "classic", s.n.identity.peerId, 3);
	// longer than the admission deadline of 1 s: the connection stays and is admitted afterwards
	assert.equal(await redeem(c, inv.code), "ok");
	assert.ok(!c.closed);
	assert.equal(await invokeName(c, "echo", [7]), 7);
	await assert.rejects(invokeName(c, "secret", []), (e) => isCallError(e) && e.callCode === CODE.forbidden);

	// the code is in none of the two HELLO payloads
	const has = (b: Uint8Array) => Buffer.from(b).includes(Buffer.from(inv.code));
	assert.ok(!has(encodeHello(c.sc.remoteHello!, false)));
	const atA = s.conns.find((x) => !x.closed)!;
	assert.ok(!has(encodeHello(atA.sc.remoteHello!, true)));

	// audit: kind invite with reason and id, never the code
	const peerC = createIdentity(seed(3), "classic").peerId;
	const entries = readAudit(s.n.rpc.audit!, 0).filter((e) => e.kind === "invite");
	assert.deepEqual(
		entries.map((e) => e.detail),
		[`ok ${inviteId(inv.code)}`],
	);

	// privacy: the redemption is in the export
	const exp = privacyExport(s.n, s.admin, peerC) as { invites: Array<{ id: string }> };
	assert.deepEqual(
		exp.invites.map((x) => x.id),
		[inviteId(inv.code)],
	);

	// revoke: one entry, the token stops working on the open connection, the redemption is gone
	const ms = adminInviteMethods(s.n, s.admin);
	assert.equal(await adminCall(ms, "admin.invites.revoke", [inviteId(inv.code)]), 1);
	await assert.rejects(invokeName(c, "echo", [1]), (e) => isCallError(e) && e.callCode === CODE.forbidden);
	assert.deepEqual(loadInviteRecords(dir), [], "used up and all tokens revoked: record deleted (EL19)");
	await assert.rejects(Promise.resolve().then(() => adminCall(ms, "admin.invites.revoke", [inviteId(inv.code)])), (e) => isCallError(e) && e.callCode === CODE.notFound);

	// privacy delete: a second redemption goes, its token is revoked first
	s.n.rpc.invite = real;
	const two = parseInvite(invite(dir, s.n.identity.peerId, `127.0.0.1:${s.port}`, { uses: 2 }));
	const d = await raw(t, s.addr, "classic", s.n.identity.peerId, 4);
	assert.equal(await redeem(d, two.code), "ok");
	const peerD = createIdentity(seed(4), "classic").peerId;
	const del = (await privacyDelete(s.n, s.admin, peerD)) as { deleted: { invites: number }; retained: { revocations: number } };
	assert.equal(del.deleted.invites, 1);
	assert.equal(del.retained.revocations, 1);
	assert.deepEqual(loadInviteRecords(dir), [], "the invitation is closed with it (IW4)");
});

test("over a connection the inviting node has dialed itself: answered, and the brake counts for the address there (IW10)", async (t) => {
	const aDir = nodeDir(t, 1, "classic", { invite: { groups: ["visitors"] } });
	const [a, b] = [await runNode(join(aDir, "node.json"), { methods }), await runNode(join(nodeDir(t, 2, "classic"), "node.json"))];
	for (const n of [a, b]) t.after(() => void n.close());
	await a.dial(b.peerId, [parseMultiaddr(`/ip4/127.0.0.1/tcp/${b.addresses[0]!.split(":").at(-1)}`)]);
	for (let i = 0; i < 200 && nodeConns(b, a.peerId).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
	// nobody answers at the address of the invitation: only the open connection is left
	const r = await acceptInvite(b, invite(aDir, a.peerId, "127.0.0.1:1"));
	assert.equal(await invokeName(r.conn, "echo", ["hi"]), "hi");
	for (let i = 0; i < 5; i++) assert.equal(await redeem(r.conn, randomBytes(16)), `${CODE.forbidden} ${INVITE_REFUSED}`);
	assert.equal(await redeem(r.conn, randomBytes(16)), `${CODE.tooMany} ${INVITE_TOO_MANY}`);
	// the same key as for a connection from there
	const c = await raw(t, { host: "127.0.0.1", port: Number(a.addresses[0]!.split(":").at(-1)) }, "classic", a.peerId, 5);
	assert.equal(await redeem(c, randomBytes(16)), `${CODE.tooMany} ${INVITE_TOO_MANY}`);
});

test("without invite and over the local transport $invite is 404 (EL9)", async (t) => {
	const off = await serveA(t, nodeDir(t, 1, "classic"));
	const c = await raw(t, off.addr, "classic", off.n.identity.peerId, 3);
	assert.equal(await redeem(c, randomBytes(16)), `${CODE.notFound}`);

	const on = await serveA(t, nodeDir(t, 2, "classic", { invite: { groups: ["visitors"] } }));
	const path = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}redeem-${randomBytes(8).toString("hex")}` : join(mkdtempSync(join(tmpdir(), "alligator-redeem-sock-")), "node.sock");
	on.servers.push(await serveLocal(on.service, on.cfg, path));
	const l = await raw(t, { path }, "classic", on.n.identity.peerId, 3);
	assert.equal(await redeem(l, randomBytes(16)), `${CODE.notFound}`);
});

test("admin.tokens.put with root-id keeps a token of a foreign root with .root; remove deletes both (EL16)", async (t) => {
	const a = await nodeFromConfig(await loadNodeConfig(join(nodeDir(t, 1, "pq", { invite: { groups: ["visitors"] } }), "node.json")));
	const bDir = nodeDir(t, 2, "pq");
	const b = await nodeFromConfig(await loadNodeConfig(join(bDir, "node.json")));
	const ms = adminWriteMethods(b);
	const rootId = a.inviteRoot!.rootId;
	const issue = async (holder: Uint8Array) => tokenText(await issueInviteToken(a.inviteRoot!, { holder, groups: ["visitors"], node: a.identity.peerId, validS: 3600 }, nowS()), { withKey: true });
	const good = await issue(b.identity.peerId);
	const err = (f: () => unknown) => Promise.resolve().then(f).then(() => "ok", fail);
	assert.equal(await err(() => adminCall(ms, "admin.tokens.put", [good])), `${CODE.badRequest} token rejected: root`);
	const foreign = await issue(a.identity.peerId);
	assert.equal(await err(() => adminCall(ms, "admin.tokens.put", [foreign, rootId])), `${CODE.badRequest} token rejected: holder`);
	assert.equal(await err(() => adminCall(ms, "admin.tokens.put", [good, new Uint8Array(3)])), `${CODE.badRequest} not a valid root ID`);
	const ref = (await adminCall(ms, "admin.tokens.put", [good, rootId])) as Uint8Array;
	assert.ok(existsSync(join(bDir, "held", toHex(ref))));
	assert.ok(existsSync(join(bDir, "held", `${toHex(ref)}.root`)));
	assert.deepEqual(await adminCall(ms, "admin.tokens.ls", []), [ref]);
	await adminCall(ms, "admin.tokens.remove", [ref]);
	assert.ok(!existsSync(join(bDir, "held", `${toHex(ref)}.root`)));
});

test("many wrong codes at the same time are not more than 5 either (IW7)", async (t) => {
	const a = await serveA(t, nodeDir(t, 1, "classic", { invite: { groups: ["visitors"] } }));
	const ask = () => a.n.rpc.invite!({ peer: createIdentity(seed(3), "classic").peerId, from: "ip:127.0.0.1", args: [randomBytes(16)] }).then(() => "ok", fail);
	const got = await Promise.all(Array.from({ length: 12 }, ask));
	assert.equal(got.filter((x) => x === `${CODE.forbidden} ${INVITE_REFUSED}`).length, 5, got.join(", "));
	assert.equal(got.filter((x) => x === `${CODE.tooMany} ${INVITE_TOO_MANY}`).length, 7);
	assert.equal(a.n.inviteBrake.shares.size, 0); // they take nothing of what the valid ones may
});

test("what cannot be kept leaves the inviting node no counter-token either (IW9)", async (t) => {
	const s = await serveA(t, nodeDir(t, 1, "classic", { invite: { groups: ["visitors"] } }));
	const bDir = nodeDir(t, 2, "classic", { invite: { groups: ["visitors"] } });
	const b = await runNode(join(bDir, "node.json"), { methods });
	t.after(() => void b.close());
	rmSync(join(bDir, "renewals.todo"), { force: true });
	mkdirSync(join(bDir, "renewals.todo", "in-the-way"), { recursive: true });
	const text = invite(dirname(s.n.path), s.n.identity.peerId, `127.0.0.1:${s.port}`, { mutual: true });
	assert.notEqual(await acceptInvite(b, text, { backGroups: ["visitors"] }).then(() => "ok", fail), "ok");
	assert.equal(loadInviteRecords(dirname(s.n.path))[0]?.redeemed.length, 1); // the inviting node did answer
	assert.deepEqual(loadInviteRecords(bDir), []);
});

test("an answer that is no token leaves the inviting node no counter-token (IW9)", async (t) => {
	const s = await serveA(t, nodeDir(t, 1, "classic", { invite: { groups: ["visitors"] } }));
	const bDir = nodeDir(t, 2, "classic", { invite: { groups: ["visitors"] } });
	const b = await runNode(join(bDir, "node.json"), { methods });
	t.after(() => void b.close());
	const real = s.n.rpc.invite!;
	let back: Uint8Array | undefined;
	s.n.rpc.invite = async (r) => {
		back = ((r.args[1] as Value[])[1] as Value[])[0] as Uint8Array;
		return { ...(await real(r)), value: ["no token"] };
	};
	const text = invite(dirname(s.n.path), s.n.identity.peerId, `127.0.0.1:${s.port}`, { mutual: true });
	assert.equal(await acceptInvite(b, text, { backGroups: ["visitors"] }).then(() => "ok", fail), `${CODE.internal} invalid answer to $invite`);
	assert.deepEqual(loadInviteRecords(bDir), []);
	const n = await nodeFromConfig(await loadNodeConfig(join(bDir, "node.json")));
	assert.equal(addToken(n.authorizer, s.n.identity.peerId, { token: back! }), "revoked");
});
