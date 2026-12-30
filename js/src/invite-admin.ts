/**
 * admin.invites.* (EL21): the admin methods of the invitations at the inviting node A.
 */

import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AdminState, ADMIN_DESCRIBE, type Feed, follow, push } from "./admin.ts";
import { equalBytes } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { isUint, type Value } from "./cbor.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { omittedAddrs } from "./invite.ts";
import { KIND } from "./manifest.ts";
import { multiaddrText } from "./multiaddr.ts";
import type { NodeSetup } from "./node.ts";
import { activeKey } from "./node-keys.ts";
import { callError, type ServiceMethod } from "./rpc.ts";
import { INVITE_DIR } from "./invites.ts";
import { bad, isName, type InviteRecord, inviteRecordId, INVITE_ID, recordArg, loadInviteRecords, inviteRecordDone } from "./invite-records.ts";
import { type InviteCreate, createInvite, inviteInfo, inviteCandidates } from "./invite-create.ts";
import { revokeRedemptions, storeInviteRecord } from "./invite-redeem.ts";
import { type InvitePending, inviteLocked, invitePendingValue, confirmInvite } from "./invite-confirm.ts";
import { type InviteAcceptor, acceptInviteWith } from "./invite-accept.ts";
import { inviteRenewMethod } from "./invite-renew.ts";
import { inviteChangedMethod, refreshChanged, regroupArg, regroupRedemption, tellChanged } from "./invite-regroup.ts";
import { DEVICE_OP_RENEWED, tellRevoked, syncInvites, inviteDeviceMethods, adminDeviceMethods } from "./invite-devices.ts";

// ---------------------------------------------------------------------------
// Admin API (EL21)

/** IDs of admin.invites.* (PLANUNG EL21). */
export const ADMIN_INVITE_IDS = { renew: 66, ls: 67, create: 68, remove: 69, revoke: 70, pending: 71, confirm: 72, accept: 73, root: 74, devicesRevoke: 75, devicesLost: 76, inviteGone: 77, lost: 78, devices: 79, close: 80, regroup: 97, changed: 98 };

function inviteCreateArg(v: Value | undefined): InviteCreate {
	if (v === null || typeof v !== "object" || Array.isArray(v) || v instanceof Uint8Array) throw bad("argument must be a map");
	const c: InviteCreate = { groups: [] };
	for (const [k, x] of Object.entries(v as { [k: string]: Value })) {
		const uint = () => {
			if (!isUint(x) || x === 0) throw bad(`args[0].${k}: positive uint`);
			return x;
		};
		const bool = () => {
			if (typeof x !== "boolean") throw bad(`args[0].${k}: bool`);
			return x;
		};
		switch (k) {
			case "groups":
				if (!Array.isArray(x)) throw bad("args[0].groups: list");
				x.forEach((g, i) => {
					if (!isName(g)) throw bad(`args[0].groups[${i}]: not a valid group name`);
					c.groups.push(g);
				});
				break;
			case "uses":
				c.uses = uint();
				break;
			case "expiresS":
				c.expiresS = uint();
				break;
			case "validS":
				c.validS = uint();
				break;
			case "confirm":
				c.confirm = bool();
				break;
			case "mutual":
				c.mutual = bool();
				break;
			case "device":
				c.device = bool();
				break;
			case "net":
				c.net = bool();
				break;
			case "anywhere":
				c.anywhere = bool();
				break;
			case "label":
				if (typeof x !== "string") throw bad("args[0].label: string");
				c.label = x;
				break;
			default:
				throw bad(`args[0].${k}: unknown`);
		}
	}
	return c;
}

/** A peer ID as an argument of an admin method. */
function peerIdArg(v: Value | undefined): PeerId {
	if (!(v instanceof Uint8Array)) throw bad("peer-id must be bstr");
	try {
		return parsePeerId(v);
	} catch {
		throw bad("not a valid peer ID");
	}
}

/**
 * admin.invites.ls, .create, .remove, .close, .revoke, .regroup, .pending, .confirm, .accept and .root of a
 * node from node.json, with invite also node.invite.renew (EL17). `dial` is the node's own
 * dialing (D4) for .accept; without it .accept gives 503.
 */
export function adminInviteMethods(n: NodeSetup, s: AdminState, ids = ADMIN_INVITE_IDS, dial?: InviteAcceptor["dial"]): ServiceMethod[] {
	const dir = dirname(n.path);
	const nowS = () => Math.floor(Date.now() / 1000);
	const method = (name: string, id: number, argc: number | [number, number], usage: string, f: (args: Value[]) => Value | Promise<Value>): ServiceMethod => ({
		name,
		id,
		describe: ADMIN_DESCRIBE[name]!,
		handler: (c) => {
			const [lo, hi] = typeof argc === "number" ? [argc, argc] : argc;
			if (c.args.length < lo || c.args.length > hi) throw bad(usage);
			return f(c.args);
		},
	});
	return [
		method("admin.invites.ls", ids.ls, 0, "[]", () => {
			const now = nowS();
			const out: Value[] = [];
			for (const r of loadInviteRecords(dir)) {
				if (inviteRecordDone(r, now)) rmSync(join(dir, INVITE_DIR, inviteRecordId(r)), { force: true });
				else out.push(inviteInfo(r));
			}
			return out;
		}),
		method("admin.invites.create", ids.create, 1, "[{groups, ? uses, ? expiresS, ? validS, …}]", (a) => {
			const c = inviteCreateArg(a[0]);
			const candidates = inviteCandidates(s);
			const { record, text } = createInvite(dir, n.invite, n.identity.peerId, activeKey(n.keys), candidates, c, nowS());
			const omitted = omittedAddrs(text, candidates).map(multiaddrText);
			return { id: inviteRecordId(record), text, expires: record.expires, ...(omitted.length ? { omitted } : {}) };
		}),
		// under the lock of the invitation: a redemption that runs now must not write its record back over this
		method("admin.invites.remove", ids.remove, 1, "[id]", (a) =>
			inviteLocked(n.inviteWaiting, String(a[0]), async () => {
				const r = recordArg(dir, a[0]);
				const now = nowS();
				if (r && r.redeemed.some((x) => x.until > now)) throw bad("redeemed: close or revoke it instead");
				rmSync(join(dir, INVITE_DIR, a[0] as string), { force: true });
				return null;
			}),
		),
		method("admin.invites.close", ids.close, 1, "[id]", (a) =>
			inviteLocked(n.inviteWaiting, String(a[0]), async () => {
				const r = recordArg(dir, a[0]);
				if (!r) throw bad("invalid invite record");
				r.uses = 0;
				storeInviteRecord(dir, r, nowS());
				return null;
			}),
		),
		method("admin.invites.revoke", ids.revoke, [1, 2], "[id, ? peer-id]", async (a) => {
			recordArg(dir, a[0]);
			const peer = a.length > 1 ? peerIdArg(a[1]) : undefined;
			const [count, peers] = await inviteLocked(n.inviteWaiting, a[0] as string, async (): Promise<[number, PeerId[]]> => {
				const r = recordArg(dir, a[0]);
				if (!r) throw bad("invalid invite record");
				if (peer && !r.redeemed.some((x) => equalBytes(x.peer, peer))) throw callError(CODE.notFound, "peer did not redeem this invitation");
				const who = r.redeemed.filter((x) => !peer || equalBytes(x.peer, peer)).map((x) => x.peer);
				const k = revokeRedemptions(n, r, (x) => !peer || equalBytes(x.peer, peer));
				// also if nobody has redeemed it yet
				r.uses = 0;
				storeInviteRecord(dir, r, nowS());
				return [k, who];
			});
			refreshChanged(n);
			// the other own devices revoke them too (EL24)
			await tellRevoked(n, peers);
			await syncInvites(n, s.conns.keys());
			return count;
		}),
		method("admin.invites.regroup", ids.regroup, 3, "[id, peer-id, [1*4 group]]", async (a) => {
			recordArg(dir, a[0]);
			const peer = peerIdArg(a[1]);
			const done = await regroupRedemption(n, a[0] as string, peer, regroupArg(n, a[2]), s.conns.keys(), nowS());
			if (done.changed) tellChanged(n, [...s.conns.keys()].filter((c) => c.peer && equalBytes(c.peer, peer)));
			if (done.taken) {
				// what the other own devices renewed for it still has the old groups
				await tellRevoked(n, [peer], DEVICE_OP_RENEWED);
				await syncInvites(n, s.conns.keys());
			}
			return done.count;
		}),
		method("admin.invites.accept", ids.accept, [1, 4], "[invite-text, ? back-groups / null, ? device, ? follow]", async (a) => {
			const [text, groups, device, follow] = a;
			const back = groups === null ? undefined : groups;
			if (typeof text !== "string") throw bad("invite-text must be tstr");
			if (back !== undefined && (!Array.isArray(back) || !back.every(isName))) throw bad("back-groups must be a list of group names");
			if (device !== undefined && typeof device !== "boolean") throw bad("device must be bool");
			if (follow !== undefined && typeof follow !== "boolean") throw bad("follow must be bool");
			if (!dial) throw callError(CODE.unreachable, "node cannot dial");
			const r = await acceptInviteWith({ dial, setup: n }, text, { ...(back === undefined ? {} : { backGroups: back as string[] }), ...(device ? { device } : {}), ...(follow ? { follow } : {}) });
			return { peer: r.peer, root: r.rootId, ref: r.ref, back: r.back, device: r.device };
		}),
		{
			name: "admin.invites.pending",
			id: ids.pending,
			describe: ADMIN_DESCRIBE["admin.invites.pending"]!,
			kind: KIND.output,
			stream: async (c, _in, out, signal) => {
				if (c.args.length !== 1) throw bad("[live]");
				const live = c.args[0];
				if (typeof live !== "boolean") throw bad("live must be bool");
				const f: Feed = { items: [], over: false };
				const watch = (p: InvitePending, end?: number) => push(f, invitePendingValue(p, end));
				if (live) n.inviteWaiting.watchers.add(watch);
				try {
					const now = [...n.inviteWaiting.waiting.values()].map((e) => e.p).sort((a, b) => a.since - b.since);
					for (const p of now) await out(invitePendingValue(p));
					if (!live) return now.length;
					return await follow(f, out, signal);
				} finally {
					n.inviteWaiting.watchers.delete(watch);
				}
			},
		},
		method("admin.invites.confirm", ids.confirm, 3, "[id, peer-id, ok]", (a) => {
			const [id, peer, ok] = a;
			if (typeof id !== "string" || !INVITE_ID.test(id)) throw bad("id must be 16 lowercase hex characters");
			if (!(peer instanceof Uint8Array)) throw bad("peer-id must be bstr");
			if (typeof ok !== "boolean") throw bad("ok must be bool");
			if (!confirmInvite(n.inviteWaiting, id, peer, ok)) throw callError(CODE.notFound, "no waiting redemption");
			return null;
		}),
		method("admin.invites.root", ids.root, 0, "[]", () => {
			const r = n.inviteRoot;
			if (!r) throw bad("invitations are off (no invite in node.json)");
			return r.mldsa ? [r.rootId, r.mldsa.publicKey] : [r.rootId];
		}),
		// node.invite.renew only on nodes with invite (EL17)
		...(n.invite && n.inviteRoot ? [inviteRenewMethod(n, ids.renew)] : []),
		inviteChangedMethod(n, ids.changed, () => s.conns.keys()),
		...inviteDeviceMethods(n, ids),
		...adminDeviceMethods(n, s, ids),
	];
}
