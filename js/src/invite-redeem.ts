/**
 * Redeeming at A (EL9–EL15, step 4c.4): arguments and brakes of `$invite`, the hook that
 * answers it, and revoking or forgetting redemptions.
 */

import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleFromValue, bundleValue } from "./access.ts";
import { audit } from "./audit.ts";
import { checkForeignToken, revoke, type TokenBundle } from "./authorizer.ts";
import { tokenRevocationIds } from "./biscuit.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { encodeValue, type Value } from "./cbor.ts";
import type { PeerId } from "./identity.ts";
import { INVITE_CODE_LEN, INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, inviteCodeHash } from "./invite.ts";
import { keepForeignToken, type NodeSetup } from "./node.ts";
import { addRevocation, revocationsSince } from "./revocations.ts";
import { signRevocation } from "./roots.ts";
import { callError, type InviteHook } from "./rpc.ts";
import { INVITE_DIR, issueInviteToken } from "./invites.ts";
import { bad, type InviteRedemption, type InviteRecord, inviteRecordId, decodeInviteRecord, saveInviteRecord, loadInviteRecords, inviteRecordDone, isDeviceRenewal } from "./invite-records.ts";
import { noteFounder } from "./key-todo.ts";
import { isExcluded } from "./renewals.ts";
import { INVITE_CONFIRM_MS, type InvitePending, inviteLocked, waitConfirm } from "./invite-confirm.ts";
import { ownDevices, addDevice } from "./invite-devices.ts";

// ---------------------------------------------------------------------------
// Redeeming at A: $invite (EL9–EL12, step 4c.4)

/** Brakes of `$invite` (EL11, SPEC 9.2): fixed, not in `limits`. */
export const INVITE_LIMITS = {
	/** failed attempts per IPv4 address, IPv6 /64 or relay peer (there a valid code still goes through, RF5) … */
	failures: 5,
	/** … within this window (ms), then 429 until it ends */
	windowMs: 600_000,
	/** redemptions at the same time in the node, and at each relay on its own */
	concurrent: 4,
	/** attempts per minute in the node, and at each relay on its own */
	perMinute: 60,
	/** CBOR size of the arguments without `back` */
	args: 32,
	/** with `back` (token, seal and root-pq-key in profile pq) */
	argsBack: 12_288,
} as const;

/** The one text of every refusal (EL10): no oracle, the reason is only in the audit log. */
export const INVITE_REFUSED = "invite";
/** Text of 429 (EL11). */
export const INVITE_TOO_MANY = "too many invite attempts";

/** Redemptions running and attempts in this minute. */
export type InviteShare = { running: number; minute: { start: number; n: number } };
/** Failed attempts per source; the share of the node and one of its own per relay (RF5). */
export type InviteBrake = { fails: Map<string, { start: number; n: number }>; shares: Map<string, InviteShare> };

/** The empty brake of a node. */
export function createInviteBrake(): InviteBrake {
	return { fails: new Map(), shares: new Map() };
}

/**
 * Removes what brakes nothing any more (13.3): failed attempts whose window is over and shares
 * without a running redemption whose minute is over. Whoever is braked now stays braked.
 */
export function sweepInviteBrake(b: InviteBrake, now = Date.now()): void {
	for (const [k, f] of b.fails) if (now - f.start >= INVITE_LIMITS.windowMs) b.fails.delete(k);
	for (const [k, s] of b.shares) if (s.running === 0 && now - s.minute.start >= 60_000) b.shares.delete(k);
}

/** The counter-token of `back` (EL15, PLANUNG IC1): root ID of B's invitation root and token. */
export type InviteBack = { rootId: Uint8Array; bundle: TokenBundle };

/**
 * Checks the arguments of `$invite` (EL10, EL11, IC1): `[code: bstr .size 16, ? back:
 * [root-id, token-result]]`. The same messages in TS, Go and Rust (11.1).
 */
export function inviteArgs(args: Value[]): { code: Uint8Array; back?: InviteBack } {
	if (args.length < 1 || args.length > 2) throw bad("[code, ? back]");
	if (encodeValue(args).length > (args.length > 1 ? INVITE_LIMITS.argsBack : INVITE_LIMITS.args)) throw bad("arguments too large");
	const code = args[0];
	if (!(code instanceof Uint8Array) || code.length !== INVITE_CODE_LEN) throw bad(`code must be ${INVITE_CODE_LEN} bytes`);
	if (args.length === 1) return { code };
	const b = args[1];
	const bundle = Array.isArray(b) && b.length === 2 && b[0] instanceof Uint8Array ? bundleFromValue(b[1]!) : undefined;
	if (!bundle) throw bad("back must be [root-id, token-result]");
	return { code, back: { rootId: (b as Value[])[0] as Uint8Array, bundle } };
}

/** The record of an invitation by its code hash; undefined if there is none. */
function recordOf(dir: string, id: string, hash: Uint8Array): InviteRecord | undefined {
	try {
		const r = decodeInviteRecord(new Uint8Array(readFileSync(join(dir, INVITE_DIR, id))));
		return timingSafeEqual(r.codeHash, hash) ? r : undefined;
	} catch {
		return undefined;
	}
}

/** What `peer` got for this invitation, as long as it is valid. */
const redeemedBy = (r: InviteRecord, peer: PeerId, nowS: number) => r.redeemed.find((x) => equalBytes(x.peer, peer) && x.until > nowS && x.tokens.length > 0);

/** Would `peer` get a token for this code now, confirmation aside (RF5)? A used or expired one counts as wrong. */
function redeemable(dir: string, id: string, hash: Uint8Array, peer: PeerId, now: number): boolean {
	const r = recordOf(dir, id, hash);
	const nowS = Math.floor(now / 1000);
	return !!r && ((r.expires > nowS && r.uses > 0) || !!redeemedBy(r, peer, nowS));
}

/** Options of the `$invite` handler; tests shorten the wait. */
export type InviteHookOptions = { now?: () => number; confirmMs?: number };

/**
 * The handler of `$invite` for a node with `invite` (EL9–EL11, EL13–EL15, EL19): order
 * arguments, brake, code hash, expiry, uses, excluded, `back`, confirmation, issue. The same
 * peer gets its token again without a new use while the record exists. Checks and issuing of
 * one invitation run one after the other, so of two with `uses: 1` exactly one wins; the wait
 * for a human runs outside, and after it the record is checked again. An invitation that
 * somebody redeemed who is excluded from the network, or is to be, is closed: that one knows
 * its text and could come back with a new key pair (2.6).
 */
export function createInviteHook(n: NodeSetup, o: InviteHookOptions = {}): InviteHook {
	const now = o.now ?? Date.now;
	const confirmMs = o.confirmMs ?? INVITE_CONFIRM_MS;
	const dir = dirname(n.path);
	const brake = n.inviteBrake;
	const locked = <T>(id: string, f: () => Promise<T>): Promise<T> => inviteLocked(n.inviteWaiting, id, f);
	const log = (peer: PeerId, detail: string) => {
		if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail });
	};
	const tooMany = (peer: PeerId) => {
		log(peer, "rate");
		return callError(CODE.tooMany, INVITE_TOO_MANY);
	};
	// excluded from the network, or waiting for the next key to be: then only an invitation made after that is for it (2.6)
	const out = (r: InviteRecord, p: PeerId) => isExcluded(n.keys.ring, p) || n.keyTodo.peers.some((x) => x.state !== "done" && equalBytes(x.peer, p) && r.created * 1000 <= x.since);
	return async ({ peer, from, args, signal }) => {
		const { code, back } = inviteArgs(args);
		const t = now();
		const f = brake.fails.get(from);
		if (f && t - f.start >= INVITE_LIMITS.windowMs) brake.fails.delete(from);
		const hash = inviteCodeHash(code);
		const id = toHex(hash.subarray(0, 8));
		// everyone who comes over a relay is one source: there the wrong codes of one must not
		// lock out the valid code of another (RF5)
		const relayed = from.startsWith("relay:");
		if ((brake.fails.get(from)?.n ?? 0) >= INVITE_LIMITS.failures && !(relayed && redeemable(dir, id, hash, peer, t))) throw tooMany(peer);
		const share = brake.shares.get(relayed ? from : "") ?? { running: 0, minute: { start: 0, n: 0 } };
		brake.shares.set(relayed ? from : "", share);
		if (share.running >= INVITE_LIMITS.concurrent) throw tooMany(peer);
		if (t - share.minute.start >= 60_000) share.minute = { start: t, n: 0 };
		if (share.minute.n >= INVITE_LIMITS.perMinute) throw tooMany(peer);
		share.minute.n++;
		const refuse = (reason: string) => {
			const e = brake.fails.get(from);
			if (e) e.n++;
			else brake.fails.set(from, { start: t, n: 1 });
			log(peer, reason);
			return callError(CODE.forbidden, INVITE_REFUSED);
		};
		const root = n.inviteRoot!;
		const result = (tok: { token: Uint8Array; seal?: Uint8Array }) => {
			const bundle: TokenBundle = { token: tok.token, ...(tok.seal ? { seal: tok.seal, rootPqKey: root.mldsa!.publicKey } : {}) };
			// the other own devices, so that B reaches them and takes their reports (EL23)
			const devices = ownDevices(dir, peer);
			return { value: devices.length ? [root.rootId, bundleValue(bundle), devices] : [root.rootId, bundleValue(bundle)], bundle };
		};
		type Done = { done: { value: Value; bundle: TokenBundle }; device?: InviteBack };
		type Step = Done | { wait: InviteRecord };
		// checks under the lock of the invitation; `confirmed` after a human said yes
		const step = (confirmed: boolean) =>
			locked(id, async (): Promise<Step> => {
				const r = recordOf(dir, id, hash);
				if (!r) throw refuse("unknown");
				const nowS = Math.floor(now() / 1000);
				// without the bit mutual, back is ignored (EL15)
				const b = (r.flags & INVITE_MUTUAL) !== 0 ? back : undefined;
				const device = (r.flags & INVITE_DEVICE) !== 0 ? b : undefined;
				const again = redeemedBy(r, peer, nowS);
				if (again) {
					if (b) keepBack(n, b);
					log(peer, `ok ${id}`);
					return { done: result(again.tokens.at(-1)!), ...(device ? { device } : {}) };
				}
				if (r.expires <= nowS) throw refuse(`expired ${id}`);
				if (r.uses <= 0) throw refuse(`used ${id}`);
				if (out(r, peer) || r.redeemed.some((x) => out(r, x.peer))) {
					r.uses = 0;
					saveInviteRecord(dir, r);
					throw refuse(`closed ${id}`);
				}
				if (b) checkBack(n, b);
				// an own device brings its invitation root (EL23)
				if (r.flags & INVITE_DEVICE && !b) throw bad("device needs back");
				if (r.flags & INVITE_CONFIRM && !confirmed) return { wait: r };
				const issued = await issueInviteToken(root, { holder: peer, groups: r.groups, ...(r.anywhere ? {} : { node: n.identity.peerId }), validS: r.validS }, nowS);
				const tok = { token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) };
				r.uses--;
				r.redeemed.push({ peer: peer.slice(), time: nowS, until: nowS + r.validS, tokens: [tok] });
				saveInviteRecord(dir, r);
				// somebody came into the network through this node: it never becomes a guest (2.6)
				noteFounder(dir, n.keyTodo);
				if (b) keepBack(n, b);
				log(peer, `ok ${id}`);
				return { done: result(tok), ...(device ? { device } : {}) };
			});
		// the roots are swapped outside the lock of the record (EL23)
		const finish = async (s: Done) => {
			if (s.device) await addDevice(n, peer, s.device.rootId, s.device.bundle.rootPqKey);
			return s.done;
		};
		share.running++;
		try {
			const first = await step(false);
			if ("done" in first) return await finish(first);
			const r = first.wait;
			const p: InvitePending = { id, peer: peer.slice(), label: r.label, groups: r.groups, since: now() };
			if (!(await waitConfirm(n.inviteWaiting, p, confirmMs, signal))) throw refuse(`declined ${id}`);
			const second = await step(true);
			if ("done" in second) return await finish(second);
			throw refuse(`declined ${id}`);
		} finally {
			share.running--;
		}
	};
}

/** Checks `back` like admin.tokens.put with a root ID (EL15, EL16): holder = A. */
function checkBack(n: NodeSetup, back: InviteBack): void {
	let res: string;
	try {
		res = checkForeignToken(n.authorizer, back.rootId, n.identity.peerId, back.bundle);
	} catch {
		res = "root";
	}
	if (res !== "ok") throw bad(`back rejected: ${res}`);
}

/** Keeps the checked counter-token in `held/` with `.root` (EL15). */
function keepBack(n: NodeSetup, back: InviteBack): void {
	checkBack(n, back);
	keepForeignToken(n, back.rootId, back.bundle);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
	return d === 0;
}

/**
 * Revokes the tokens of the redemptions `which` of a record with the invitation root (EL18):
 * one entry per token (`seq` after the highest of the root, `until` = expiry of the
 * redemption), taken over at once, then the redemptions leave the record. The invitation
 * cannot be redeemed any more after that: whoever lost its token knows the text. Returns the
 * number of entries.
 */
export function revokeRedemptions(n: NodeSetup, r: InviteRecord, which: (x: InviteRedemption) => boolean): number {
	const root = n.inviteRoot;
	const store = n.rpc.revocations;
	if (!root || !store) return 0;
	let seq = revocationsSince(store, root.rootId, 0).maxSeq ?? 0;
	let count = 0;
	if (r.redeemed.some(which)) r.uses = 0;
	for (const x of r.redeemed.filter(which)) {
		for (const t of x.tokens) {
			let ids: Uint8Array[];
			try {
				ids = tokenRevocationIds(t.token);
			} catch {
				continue;
			}
			const res = addRevocation(store, signRevocation(root, ++seq, ids[0]!, x.until));
			if (res.result === "ok") revoke(n.authorizer, [res.revocation!.revocationId]);
			count++;
		}
	}
	r.redeemed = r.redeemed.filter((x) => !which(x));
	return count;
}

/** Writes the record back, or deletes it when it is done (EL19). */
export function storeInviteRecord(dir: string, r: InviteRecord, nowS: number): void {
	if (inviteRecordDone(r, nowS)) rmSync(join(dir, INVITE_DIR, inviteRecordId(r)), { force: true });
	else saveInviteRecord(dir, r);
}

/** Redemptions of a peer, for admin.privacy.export (EL19): `{id, label, time, until}`. */
export function inviteRedemptionsOf(dir: string, peer: PeerId): Value[] {
	const out: Value[] = [];
	for (const r of loadInviteRecords(dir)) {
		for (const x of r.redeemed) {
			if (equalBytes(x.peer, peer)) out.push({ id: inviteRecordId(r), label: r.label, time: x.time, until: x.until });
		}
	}
	return out;
}

/**
 * Deletion for admin.privacy.delete (EL19): the peer's redemptions leave the records,
 * their tokens are revoked first. Returns `[redemptions, revocations]`.
 */
export function forgetInviteRedemptions(n: NodeSetup, peer: PeerId): [number, number] {
	const dir = dirname(n.path);
	const nowS = Math.floor(Date.now() / 1000);
	let found = 0;
	let revoked = 0;
	for (const r of loadInviteRecords(dir)) {
		const k = r.redeemed.filter((x) => equalBytes(x.peer, peer)).length;
		if (k === 0) continue;
		found += k;
		revoked += revokeRedemptions(n, r, (x) => equalBytes(x.peer, peer));
		storeInviteRecord(dir, r, nowS);
	}
	return [found, revoked];
}

/**
 * An own device is lost: every token this node gave for a token of another own device (EL24) is
 * revoked, whichever device it was. Returns the peers that held them and the number of entries.
 */
export function forgetDeviceRenewals(n: NodeSetup): [PeerId[], number] {
	const dir = dirname(n.path);
	const nowS = Math.floor(Date.now() / 1000);
	const peers: PeerId[] = [];
	let revoked = 0;
	for (const r of loadInviteRecords(dir)) {
		if (!isDeviceRenewal(r) || r.redeemed.length === 0) continue;
		for (const x of r.redeemed) if (!peers.some((p) => equalBytes(p, x.peer))) peers.push(x.peer);
		revoked += revokeRedemptions(n, r, () => true);
		storeInviteRecord(dir, r, nowS);
	}
	return [peers, revoked];
}
