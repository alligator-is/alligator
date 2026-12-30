/**
 * Records of invitations at the inviting node A in invites/<id> (EL5, EL18): format, reading
 * and writing, and the argument checks the invitation files share.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { decodeValue, encodeValue, isUint, type Value } from "./cbor.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { MAX_INVITE_GROUPS } from "./invite.ts";
import { NAME_PATTERN } from "./roots.ts";
import { callError } from "./rpc.ts";
import { INVITE_DIR } from "./invites.ts";

// ---------------------------------------------------------------------------
// Records (EL5, EL18)

export const bad = (msg: string) => callError(CODE.badRequest, msg);
export const isName = (g: unknown): g is string => typeof g === "string" && g !== "" && NAME_PATTERN.test(g);

/** A token of a redemption, in profile `pq` with its seal. */
export type RedemptionToken = { token: Uint8Array; seal?: Uint8Array };
/**
 * One redemption (filled from step 4c.4): peer ID of B, time and expiry of its tokens, tokens, and its own
 * `groups` once they were changed (`admin.invites.regroup`, PLANUNG GR1).
 */
export type InviteRedemption = { peer: PeerId; time: number; until: number; tokens: RedemptionToken[]; groups?: string[] };

/** Record of an invitation in invites/<id> (PLANUNG IA2). Never the code, only its hash (EL5). */
export type InviteRecord = {
	codeHash: Uint8Array;
	groups: string[];
	/** redemptions left */
	uses: number;
	/** Unix time in seconds */
	expires: number;
	validS: number;
	flags: number;
	anywhere: boolean;
	created: number;
	label: string | null;
	net: string | null;
	redeemed: InviteRedemption[];
	/** Renewed for these own devices: if one of them is lost, its tokens are revoked (EL24, PLANUNG IW1). */
	via?: PeerId[];
};
/** At most this many devices in `via`, and own devices in the results of `$invite` and `node.invite.renew`. */
export const MAX_INVITE_DEVICES = 16;

/** The groups of a redemption: its own, or those of the invitation. */
export const redemptionGroups = (r: InviteRecord, d: InviteRedemption): string[] => d.groups ?? r.groups;

/** ID of a record: the first 8 bytes of the code hash as 16 hex characters (EL5). */
export function inviteRecordId(r: InviteRecord): string {
	return toHex(r.codeHash.subarray(0, 8));
}

/**
 * CBOR [code-hash, groups, uses, expires, valid-s, flags, anywhere, created, label / null, net / null,
 * [* [peer, time, 0, until, [* [token, ? seal]], ? groups]], ? via]. The 0 keeps the place of a field that is no longer used.
 */
export function encodeInviteRecord(r: InviteRecord): Uint8Array {
	const red: Value[] = r.redeemed.map((x) => [x.peer, x.time, 0, x.until, x.tokens.map((t) => (t.seal ? [t.token, t.seal] : [t.token])), ...(x.groups ? [x.groups] : [])]);
	return encodeValue([r.codeHash, r.groups, r.uses, r.expires, r.validS, r.flags, r.anywhere, r.created, r.label, r.net, red, ...(r.via ? [r.via] : [])]);
}

const badRecord = () => new Error("invalid invite record");

/**
 * Reads a record strictly: deterministic CBOR, types and lengths as in encodeInviteRecord. The unused field
 * may hold any number (older records), so that their tokens can still be revoked.
 */
export function decodeInviteRecord(b: Uint8Array): InviteRecord {
	let v: Value;
	try {
		v = decodeValue(b);
	} catch {
		throw badRecord();
	}
	let again: Uint8Array;
	try {
		again = encodeValue(v);
	} catch {
		throw badRecord();
	}
	if (!equalBytes(again, b) || !Array.isArray(v) || (v.length !== 11 && v.length !== 12)) throw badRecord();
	const [codeHash, groups, uses, expires, validS, flags, anywhere, created, label, net, red, via] = v;
	if (!(codeHash instanceof Uint8Array) || codeHash.length !== 32) throw badRecord();
	const isGroups = (g: Value | undefined): g is string[] => Array.isArray(g) && g.length > 0 && g.length <= MAX_INVITE_GROUPS && g.every(isName);
	if (!isGroups(groups)) throw badRecord();
	if (!isUint(uses) || !isUint(expires) || !isUint(validS) || !isUint(flags) || typeof anywhere !== "boolean" || !isUint(created)) throw badRecord();
	if ((label !== null && typeof label !== "string") || (net !== null && typeof net !== "string") || !Array.isArray(red)) throw badRecord();
	const peerOf = (p: Value | undefined): PeerId => {
		try {
			if (p instanceof Uint8Array) return parsePeerId(p);
		} catch {
			// below
		}
		throw badRecord();
	};
	if (v.length === 12 && (!Array.isArray(via) || via.length === 0 || via.length > MAX_INVITE_DEVICES)) throw badRecord();
	const redeemed = red.map((e): InviteRedemption => {
		if (!Array.isArray(e) || (e.length !== 5 && e.length !== 6)) throw badRecord();
		const [peer, time, unused, until, toks, own] = e;
		if (e.length === 6 && !isGroups(own)) throw badRecord();
		if (!isUint(time) || !isUint(unused) || !isUint(until) || !Array.isArray(toks)) throw badRecord();
		const tokens = toks.map((t) => {
			if (!Array.isArray(t) || t.length < 1 || t.length > 2 || !(t[0] instanceof Uint8Array)) throw badRecord();
			if (t.length === 1) return { token: t[0] };
			if (!(t[1] instanceof Uint8Array)) throw badRecord();
			return { token: t[0], seal: t[1] };
		});
		return { peer: peerOf(peer), time, until, tokens, ...(isGroups(own) ? { groups: own } : {}) };
	});
	return { codeHash, groups, uses, expires, validS, flags, anywhere, created, label: label as string | null, net: net as string | null, redeemed, ...(Array.isArray(via) ? { via: via.map(peerOf) } : {}) };
}

export const INVITE_ID = /^[0-9a-f]{16}$/;

/** Reads the record `invites/<id>` for an admin method: 400 for a bad ID, 404 if missing. */
export function recordArg(dir: string, id: Value | undefined): InviteRecord | undefined {
	if (typeof id !== "string" || !INVITE_ID.test(id)) throw bad("id must be 16 lowercase hex characters");
	let b: Uint8Array;
	try {
		b = new Uint8Array(readFileSync(join(dir, INVITE_DIR, id)));
	} catch {
		throw callError(CODE.notFound, "unknown invitation");
	}
	try {
		return decodeInviteRecord(b);
	} catch {
		return undefined;
	}
}

/** Writes invites/<id> via a temporary file and renaming (11.4). */
export function saveInviteRecord(dir: string, r: InviteRecord): void {
	const d = join(dir, INVITE_DIR);
	mkdirSync(d, { recursive: true, mode: 0o700 });
	const file = join(d, inviteRecordId(r));
	writeFileSync(file + ".tmp", encodeInviteRecord(r), { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

/**
 * Reads all records in invites/ (sorted by ID). Files with another name are no records;
 * an unreadable or invalid record, or one whose name does not match its code hash, is skipped.
 */
export function loadInviteRecords(dir: string): InviteRecord[] {
	const d = join(dir, INVITE_DIR);
	let names: string[];
	try {
		names = readdirSync(d).sort();
	} catch {
		return [];
	}
	const out: InviteRecord[] = [];
	for (const name of names) {
		if (!INVITE_ID.test(name)) continue;
		try {
			if (!statSync(join(d, name)).isFile()) continue;
			const r = decodeInviteRecord(new Uint8Array(readFileSync(join(d, name))));
			if (inviteRecordId(r) === name) out.push(r);
		} catch {
			// skipped
		}
	}
	return out;
}

/**
 * Is it the record of an invitation somebody could redeem? Not a counter-token (EL15) and not what
 * was renewed for a token of another own device (EL24): those are made without uses and already expired.
 */
export const isInvitation = (r: InviteRecord): boolean => r.expires > r.created;

/**
 * Does the record hold what was renewed on the word of the own device `peer` (EL24)? One from before
 * 0.162 does not say which device that was (no flags, no uses, expired when it was made): it counts for
 * each of them.
 */
export const renewedFor = (r: InviteRecord, peer: PeerId): boolean => (r.via ? r.via.some((p) => equalBytes(p, peer)) : r.flags === 0 && r.uses === 0 && r.expires === r.created);

/** The invitation can no longer be redeemed and none of its tokens is valid any more; then the record is deleted (EL19). */
export function inviteRecordDone(r: InviteRecord, nowS: number): boolean {
	if (r.expires > nowS && r.uses > 0) return false;
	return !r.redeemed.some((x) => x.until > nowS);
}
