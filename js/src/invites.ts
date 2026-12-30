/**
 * Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
 * invites/root.seed (EL2), records in invites/<id> (EL5), tokens of the invitation root
 * (EL13) and admin.invites.ls/create/remove/root (EL21). Same formats as go/invites.go and
 * rust/src/invites.rs (vectors/invite.json).
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { toHex } from "./bytes.ts";
import { parseSeedFile } from "./config.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { INVITE_VALID_S } from "./invite.ts";
import { createRoot, type IssuedToken, issueTokenCode, type Root } from "./roots.ts";
import type { Profile } from "./identity.ts";
import { isName } from "./invite-records.ts";
export { type InviteRedemption, type InviteRecord, inviteRecordId, encodeInviteRecord, decodeInviteRecord, saveInviteRecord, loadInviteRecords, inviteRecordDone } from "./invite-records.ts";
export { type InviteCreate, createInvite, inviteInfo, inviteCandidates, listenMultiaddrs } from "./invite-create.ts";
export { ADMIN_INVITE_IDS, adminInviteMethods } from "./invite-admin.ts";
export { INVITE_LIMITS, INVITE_REFUSED, INVITE_TOO_MANY, type InviteBack, inviteArgs, type InviteShare, type InviteBrake, createInviteBrake, sweepInviteBrake, type InviteHookOptions, createInviteHook, revokeRedemptions, storeInviteRecord, inviteRedemptionsOf, forgetInviteRedemptions } from "./invite-redeem.ts";
export { INVITE_CHANGED, refreshChanged, tellChanged } from "./invite-regroup.ts";
export { INVITE_CONFIRM_MS, type InvitePending, type InviteWaiting, createInviteWaiting, invitePendingValue, confirmInvite } from "./invite-confirm.ts";
export { type InviteAccepted, type InviteAcceptor, type InviteAcceptOptions, acceptInviteWith } from "./invite-accept.ts";
export { INVITE_RENEW, INVITE_RENEW_DESCRIBE, inviteRenewDue, type InviteRenewOptions, inviteRenewMethod, renewHeldInvites, INVITE_RENEW_RETRY_MS, INVITE_RENEW_CHECK_MS, METHOD_INVITE_RENEW } from "./invite-renew.ts";
export {
	INVITE_DEVICES_FILE,
	DEVICE_OP_REVOKE,
	DEVICE_OP_LOST,
	DEVICE_OP_RENEWED,
	METHOD_DEVICES_REVOKE,
	METHOD_DEVICES_LOST,
	METHOD_INVITE_GONE,
	type InviteDevice,
	type InviteDevices,
	encodeInviteDevices,
	decodeInviteDevices,
	loadInviteDevices,
	saveInviteDevices,
	ownDevices,
	heldFor,
	refreshKnownPeers,
	loseDevice,
	syncInvites,
	inviteDeviceMethods,
} from "./invite-devices.ts";

/** Folder of the invitation root and the records next to node.json. */
export const INVITE_DIR = "invites";
/** Seed of the invitation root in INVITE_DIR (EL2). */
export const INVITE_ROOT_FILE = "root.seed";

/**
 * Reads invites/root.seed in `dir` (the folder of node.json) or creates it once with a
 * random seed (64 hex characters, 0600, never overwritten; EL2).
 */
export function loadInviteRoot(dir: string, profile: Profile): Root {
	const path = join(dir, INVITE_DIR, INVITE_ROOT_FILE);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		const seed = randomBytes(32);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, toHex(seed) + "\n", { mode: 0o600, flag: "wx" });
		return createRoot(new Uint8Array(seed), profile);
	}
	const seed = parseSeedFile(text);
	if (!seed) throw new Error(`${path} must contain exactly 64 hex characters`);
	return createRoot(seed, profile);
}

/** Content of a token of the invitation root (EL13). */
export type InviteGrant = {
	holder: PeerId;
	groups: string[];
	/** Peer ID of A for `check if node(…)`; undefined = anywhere (EL13). */
	node?: PeerId;
	validS: number;
	/** Renewed for these own devices: on the word of each of them the token rests (EL24, PLANUNG IW1). */
	via?: PeerId[];
};

/**
 * Authority block of an invitation token (EL13): holder, one group fact per group, the validity
 * and `via` for the renewal at another own device (EL24), the expiry and (without anywhere) the
 * node check, in this order.
 */
export function inviteTokenCode(g: InviteGrant, nowS: number): string {
	parsePeerId(g.holder);
	if (g.groups.length === 0 || !(g.validS > 0) || g.validS > INVITE_VALID_S.max) throw new Error("invite token needs groups and a validity of at most 90 days");
	const lines = [`holder(hex:${toHex(g.holder)});`];
	for (const x of g.groups) {
		if (!isName(x)) throw new Error(`name not allowed: ${JSON.stringify(x)}`);
		lines.push(`group("${x}");`);
	}
	lines.push(`valid_s(${g.validS});`);
	for (const v of g.via ?? []) lines.push(`via(hex:${toHex(parsePeerId(v))});`);
	lines.push(`check if time($t), $t < ${new Date((nowS + g.validS) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")};`);
	if (g.node) lines.push(`check if node(hex:${toHex(parsePeerId(g.node))});`);
	return lines.join("\n");
}

/** Issues a token of the invitation root (EL13); in profile `pq` with seal. */
export async function issueInviteToken(root: Root, g: InviteGrant, nowS: number): Promise<IssuedToken> {
	return issueTokenCode(root, inviteTokenCode(g, nowS));
}
