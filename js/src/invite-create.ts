/**
 * Creating invitations (EL5–EL7): checks of the inputs, code, record and invite text, the
 * entries of admin.invites.ls and the addresses for a new invitation.
 */

import { randomBytes } from "node:crypto";
import type { AdminState } from "./admin.ts";
import type { Value } from "./cbor.ts";
import type { InviteConfig } from "./config.ts";
import type { PeerId } from "./identity.ts";
import {
	fitInvite,
	INVITE_CODE_LEN,
	INVITE_CONFIRM,
	INVITE_DEVICE,
	INVITE_GUEST,
	INVITE_EXPIRES_S,
	INVITE_MUTUAL,
	INVITE_VALID_S,
	inviteCodeHash,
	type Invite,
	MAX_INVITE_CHARS,
	MAX_INVITE_GROUPS,
	MAX_INVITE_LABEL,
	MAX_INVITE_USES,
} from "./invite.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { equalBytes } from "./bytes.ts";
import { bad, type InviteRecord, inviteRecordId, saveInviteRecord } from "./invite-records.ts";
import { ownDevices } from "./invite-devices.ts";
import { loadKeyTodo } from "./key-todo.ts";

// ---------------------------------------------------------------------------
// Creating (EL5–EL7)

/** Inputs of admin.invites.create (EL5); missing means default. */
export type InviteCreate = {
	groups: string[];
	uses?: number;
	expiresS?: number;
	validS?: number;
	/** Missing: invite.confirm applies. */
	confirm?: boolean;
	mutual?: boolean;
	device?: boolean;
	net?: boolean;
	anywhere?: boolean;
	label?: string;
};

/**
 * Checks the inputs, draws the code, writes the record and returns it with the invite text
 * (at most 400 characters, addresses from the candidates, EL7). The code exists only in the text.
 */
export function createInvite(
	dir: string,
	cfg: InviteConfig | null,
	peerId: PeerId,
	appKey: string,
	candidates: Uint8Array[],
	c: InviteCreate,
	nowS: number,
	code: Uint8Array = new Uint8Array(randomBytes(INVITE_CODE_LEN)),
): { record: InviteRecord; text: string } {
	if (!cfg) throw bad("invitations are off (no invite in node.json)");
	if (c.groups.length === 0 || c.groups.length > MAX_INVITE_GROUPS) throw bad(`args[0].groups: 1 to ${MAX_INVITE_GROUPS} groups`);
	c.groups.forEach((g, i) => {
		if (c.groups.indexOf(g) < i) throw bad(`args[0].groups[${i}]: duplicate`);
		if (!cfg.groups.includes(g)) throw bad(`args[0].groups[${i}]: scope`);
	});
	const def = (v: number | undefined, r: { default: number; min: number; max: number }, name: string) => {
		const x = v ?? r.default;
		if (x < r.min || x > r.max) throw bad(`args[0].${name}: ${r.min} to ${r.max}`);
		return x;
	};
	const uses = def(c.uses, { default: 1, min: 1, max: MAX_INVITE_USES }, "uses");
	// two devices with one code could not be told apart, and a lost one could come back with it
	if (c.device && uses !== 1) throw bad("args[0].uses: 1 for an own device");
	const expiresS = def(c.expiresS, INVITE_EXPIRES_S, "expiresS");
	const validS = def(c.validS, INVITE_VALID_S, "validS");
	const label = c.label ?? "";
	if (new TextEncoder().encode(label).length > MAX_INVITE_LABEL) throw bad(`args[0].label: at most ${MAX_INVITE_LABEL} bytes`);
	let flags = 0;
	if (c.confirm ?? cfg.confirm) flags |= INVITE_CONFIRM;
	if (c.mutual || c.device) flags |= INVITE_MUTUAL;
	if (c.device) flags |= INVITE_DEVICE;
	if (c.device && loadKeyTodo(dir).guest) flags |= INVITE_GUEST;
	const withNet = Boolean(c.net || c.device);
	const record: InviteRecord = {
		codeHash: inviteCodeHash(code),
		groups: [...c.groups],
		uses,
		expires: nowS + expiresS,
		validS,
		flags,
		// a device always, otherwise by default as soon as there are own devices (EL23)
		anywhere: c.device ? true : (c.anywhere ?? ownDevices(dir).length > 0),
		created: nowS,
		label: label === "" ? null : label,
		net: withNet ? appKey : null,
		redeemed: [],
	};
	const inv: Invite = { peerId, addrs: [], code, expires: record.expires, flags, ...(withNet ? { net: appKey } : {}) };
	let text: string;
	try {
		text = fitInvite(inv, candidates).text;
	} catch {
		throw bad(`invite longer than ${MAX_INVITE_CHARS} characters`);
	}
	saveInviteRecord(dir, record);
	return { record, text };
}

/** An invitation in admin.invites.ls (EL18), never with the code. */
export function inviteInfo(r: InviteRecord): Value {
	return {
		id: inviteRecordId(r),
		groups: r.groups,
		uses: r.uses,
		expires: r.expires,
		"valid-s": r.validS,
		flags: r.flags,
		anywhere: r.anywhere,
		label: r.label,
		created: r.created,
		redeemed: r.redeemed.map((x) => ({ peer: x.peer, time: x.time, until: x.until, ...(x.groups ? { groups: x.groups } : {}) })),
	};
}

/**
 * Addresses for a new invitation in this order (EL7): with reachability private or unknown
 * first the relays with a held reservation, then the addresses of the own record, then the
 * bound listen addresses without 0.0.0.0 and :: (PLANUNG BA8; a node on a LAN or on
 * 127.0.0.1 without `announce` has no other).
 */
export function inviteCandidates(s: AdminState): Uint8Array[] {
	const out: Uint8Array[] = [];
	if (s.reach.state !== "public") {
		for (const r of s.relays) {
			if (!r.reserved) continue;
			try {
				out.push(parseMultiaddr(r.address));
			} catch {
				// not an address
			}
		}
	}
	// behind a NAT the record names the relays too: every address only once
	for (const a of [...s.reach.addrs, ...s.listen]) if (!out.some((x) => equalBytes(x, a))) out.push(a);
	return out;
}

/** Bound TCP addresses as multiaddrs, without 0.0.0.0 and :: (for invitations, PLANUNG BA8). */
export function listenMultiaddrs(bound: { host: string; port: number }[]): Uint8Array[] {
	return bound
		.filter((a) => a.host !== "0.0.0.0" && a.host !== "::")
		.map((a) => parseMultiaddr(`/${a.host.includes(":") ? "ip6" : "ip4"}/${a.host}/tcp/${a.port}`));
}
