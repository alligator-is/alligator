import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { fitInvite, INVITE_CONFIRM, INVITE_MUTUAL, inviteCodeHash, inviteId, inviteSas, inviteSasText, inviteText, parseInvite, type Invite } from "./invite.ts";
import { parseMultiaddr } from "./multiaddr.ts";

type Vec = { name: string; seed: string; profile: Profile; addrs: string[]; code: string; expires: number; flags: number; net?: string; peer_id: string; text: string; code_hash?: string; id?: string };
type Vectors = {
	valid: Vec[];
	too_long: Vec[];
	fit: Array<Vec & { candidates: string[] }>;
	aliases: Array<{ name: string; text: string; is: string }>;
	invalid: Array<{ name: string; text: string }>;
	sas: Array<{ name: string; code: string; peer_a: string; peer_b: string; sas: number; text: string }>;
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

test("invite: comparison number (EL14)", () => {
	for (const x of v.sas) {
		const n = inviteSas(fromHex(x.code), fromHex(x.peer_a), fromHex(x.peer_b));
		assert.equal(n, x.sas, x.name);
		assert.equal(inviteSasText(n), x.text, x.name);
	}
	assert.equal(inviteSasText(7), "000 007");
});

test("invite: unknown flag bits are kept and ignored (EL6)", () => {
	const id = createIdentity(new Uint8Array(32).fill(1), "classic");
	const inv: Invite = { peerId: id.peerId, addrs: [], code: new Uint8Array(16), expires: 1, flags: 0x80 | INVITE_MUTUAL };
	const got = parseInvite(inviteText(inv));
	assert.equal(got.flags, inv.flags);
	assert.ok(got.flags & INVITE_MUTUAL);
	assert.ok(!(got.flags & INVITE_CONFIRM));
});
