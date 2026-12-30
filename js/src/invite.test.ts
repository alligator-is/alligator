import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, peerIdText, type Profile } from "./identity.ts";
import { fitInvite, INVITE_CONFIRM, INVITE_MUTUAL, inviteCodeHash, inviteId, inviteText, parseInvite, type Invite } from "./invite.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { tokenPrecheck } from "./biscuit.ts";
import { decodeValue, type Value } from "./cbor.ts";
import { INVITE_VALID_S } from "./invite.ts";
import { decodeInviteRecord, encodeInviteRecord, inviteRecordId, issueInviteToken, type InviteRecord } from "./invites.ts";
import { createRoot, inspectToken, signRevocation, verifyRevocation, verifySeal } from "./roots.ts";

type Vec = { name: string; seed: string; profile: Profile; addrs: string[]; code: string; expires: number; flags: number; net?: string; peer_id: string; text: string; code_hash?: string; id?: string };
type Vectors = {
	valid: Vec[];
	too_long: Vec[];
	fit: Array<Vec & { candidates: string[] }>;
	aliases: Array<{ name: string; text: string; is: string }>;
	invalid: Array<{ name: string; text: string }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/invite.json", import.meta.url), "utf8")) as Vectors;

function invite(x: Vec): Invite {
	const id = createIdentity(fromHex(x.seed), x.profile);
	return { peerId: id.peerId, addrs: (x.addrs ?? []).map(parseMultiaddr), code: fromHex(x.code), expires: x.expires, flags: x.flags, ...(x.net !== undefined ? { net: x.net } : {}) };
}

const plain = (i: Invite) => ({ ...i, peerId: toHex(i.peerId), addrs: i.addrs.map(toHex), code: toHex(i.code) });

test("invite: vectors (create, read, too long, fit, aliases, invalid ones)", () => {
	for (const x of v.valid) {
		const inv = invite(x);
		const s = inviteText(inv);
		assert.equal(s, x.text, x.name);
		assert.deepEqual(plain(parseInvite(s)), plain(inv), x.name);
		assert.equal(toHex(inviteCodeHash(inv.code)), x.code_hash);
		assert.equal(inviteId(inv.code), x.id);
	}
	for (const x of v.too_long) {
		const inv = invite(x);
		assert.throws(() => inviteText(inv), (e) => isAlligatorError(e, "inviteTooLong"), x.name);
		assert.deepEqual(plain(parseInvite(x.text)), plain(inv), x.name);
	}
	for (const x of v.fit) {
		const r = fitInvite(invite({ ...x, addrs: [] }), x.candidates.map(parseMultiaddr));
		assert.equal(r.text, x.text, x.name);
		assert.deepEqual(r.addrs.map(toHex), x.addrs.map((a) => toHex(parseMultiaddr(a))), x.name);
	}
	for (const x of v.aliases) assert.equal(inviteText(parseInvite(x.text)), x.is, x.name);
	for (const x of v.invalid) assert.throws(() => parseInvite(x.text), (e) => isAlligatorError(e, "invite"), x.name);
});

test("invite: unknown flag bits are kept and ignored (EL6)", () => {
	const id = createIdentity(new Uint8Array(32).fill(1), "classic");
	const inv: Invite = { peerId: id.peerId, addrs: [], code: new Uint8Array(16), expires: 1, flags: 0x80 | INVITE_MUTUAL };
	const got = parseInvite(inviteText(inv));
	assert.equal(got.flags, inv.flags);
	assert.ok(got.flags & INVITE_MUTUAL);
	assert.ok(!(got.flags & INVITE_CONFIRM));
});

// ---------------------------------------------------------------------------
// At the inviting node (step 4c.3): records, tokens of the invitation root, revocations

type RecVec = {
	name: string;
	id: string;
	code_hash: string;
	groups: string[];
	uses: number;
	expires: number;
	valid_s: number;
	flags: number;
	anywhere: boolean;
	created: number;
	label: string | null;
	net: string | null;
	redeemed: Array<{ peer: string; time: number; until: number; tokens: Array<{ token: string; seal?: string }>; groups?: string[] }>;
	via?: string[];
	record: string;
};
const rv = v as unknown as { records: RecVec[]; old_records: Array<{ name: string; old: string; record: string }>; invalid_records: Array<{ name: string; record: string }> };

test("vectors: records in invites/<id>", () => {
	assert.ok(rv.records.length > 0 && rv.old_records.length > 0 && rv.invalid_records.length > 0);
	for (const x of rv.records) {
		const r: InviteRecord = {
			codeHash: fromHex(x.code_hash),
			groups: x.groups,
			uses: x.uses,
			expires: x.expires,
			validS: x.valid_s,
			flags: x.flags,
			anywhere: x.anywhere,
			created: x.created,
			label: x.label,
			net: x.net,
			redeemed: x.redeemed.map((d) => ({ peer: fromHex(d.peer), time: d.time, until: d.until, tokens: d.tokens.map((t) => (t.seal ? { token: fromHex(t.token), seal: fromHex(t.seal) } : { token: fromHex(t.token) })), ...(d.groups ? { groups: d.groups } : {}) })),
			...(x.via ? { via: x.via.map(fromHex) } : {}),
		};
		assert.equal(toHex(encodeInviteRecord(r)), x.record, x.name);
		assert.equal(inviteRecordId(r), x.id, x.name);
		assert.deepEqual(decodeInviteRecord(fromHex(x.record)), r, x.name);
	}
	for (const x of rv.old_records) {
		assert.notEqual(x.old, x.record, x.name);
		const r = decodeInviteRecord(fromHex(x.old));
		assert.deepEqual(r, decodeInviteRecord(fromHex(x.record)), x.name);
		assert.equal(toHex(encodeInviteRecord(r)), x.record, x.name);
	}
	for (const x of rv.invalid_records) assert.throws(() => decodeInviteRecord(fromHex(x.record)), x.name);
});

test("token of the invitation root: precheck, holder, groups, expiry, node check, seal in pq; revocation by the root (EL13, EL18)", async () => {
	const now = 1_800_000_000;
	const nodeA = createIdentity(new Uint8Array(32).fill(2), "classic").peerId;
	const holder = createIdentity(new Uint8Array(32).fill(4), "classic").peerId;
	for (const p of ["classic", "pq"] as const) {
		const r = createRoot(new Uint8Array(32).fill(11), p);
		const t = await issueInviteToken(r, { holder, groups: ["chat", "files.read"], node: nodeA, validS: 3600 }, now);
		tokenPrecheck(t.token);
		const info = await inspectToken(t.token, r.rootId);
		const code = info.blocks[0]!.code;
		for (const want of [`holder(hex:${toHex(holder)})`, 'group("chat")', 'group("files.read")', "check if time($t), $t < 2027-01-15T09:00:00Z", `check if node(hex:${toHex(nodeA)})`]) {
			assert.ok(code.includes(want), `${p}: ${want} missing in ${code}`);
		}
		const rev0 = info.blocks[0]!.revocationId;
		if (p === "pq") assert.ok(t.seal && verifySeal(r.rootId, r.mldsa!.publicKey, rev0, t.seal));
		else assert.equal(t.seal, undefined);
		const anywhere = await issueInviteToken(r, { holder, groups: ["chat"], validS: 3600 }, now);
		assert.ok(!(await inspectToken(anywhere.token, r.rootId)).blocks[0]!.code.includes("node("));
		for (const g of [{ holder: new Uint8Array(3), groups: ["a"], validS: 1 }, { holder, groups: [], validS: 1 }, { holder, groups: ["a b"], validS: 1 }, { holder, groups: ["a"], validS: INVITE_VALID_S.max + 1 }]) {
			await assert.rejects(issueInviteToken(r, g, now));
		}
		const entry = signRevocation(r, 3, rev0, now + 3600);
		const got = verifyRevocation(entry, r.rootId, r.mldsa?.publicKey);
		assert.equal(got.seq, 3);
		assert.equal(got.until, now + 3600);
		assert.deepEqual(got.revocationId, rev0);
		if (p === "pq") assert.equal(((decodeValue(entry) as Value[])[3] as Value[]).length, 2);
	}
});

test("invitation addresses: record first, then the bound listen addresses without 0.0.0.0 and :: (PLANUNG BA8)", async () => {
	const { createAdmin } = await import("./admin.ts");
	const { inviteCandidates, listenMultiaddrs } = await import("./invites.ts");
	const { multiaddrText } = await import("./multiaddr.ts");
	const admin = createAdmin({ peerId: createIdentity(new Uint8Array(32).fill(1), "classic").peerId, profile: "classic", level: 0 });
	assert.deepEqual(inviteCandidates(admin), [], "no record, no listen: no address");
	admin.listen = listenMultiaddrs([
		{ host: "127.0.0.1", port: 4100 },
		{ host: "0.0.0.0", port: 4101 },
		{ host: "::", port: 4102 },
		{ host: "203.0.113.5", port: 4001 },
		{ host: "fe80::1", port: 4103 },
	]);
	admin.reach = { state: "public", addrs: [parseMultiaddr("/ip4/203.0.113.5/tcp/4001")] };
	assert.deepEqual(inviteCandidates(admin).map(multiaddrText), ["/ip4/203.0.113.5/tcp/4001", "/ip4/127.0.0.1/tcp/4100", "/ip6/fe80::1/tcp/4103"]);
	// behind a NAT the own record names the relay too (12.3): it comes only once (4c.9)
	const relay = `/ip4/203.0.113.10/tcp/4100/alg-relay/${peerIdText(admin.peerId)}`;
	admin.relays = [{ address: relay, reserved: true }];
	admin.reach = { state: "private", addrs: [parseMultiaddr("/ip4/203.0.113.5/tcp/4001"), parseMultiaddr(relay)] };
	assert.deepEqual(inviteCandidates(admin).map(multiaddrText), [relay, "/ip4/203.0.113.5/tcp/4001", "/ip4/127.0.0.1/tcp/4100", "/ip6/fe80::1/tcp/4103"]);
});
