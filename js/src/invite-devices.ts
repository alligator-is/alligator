/**
 * Own devices (EL23–EL25, step 4c.6b): invites/devices, tokens held for devices, revoking
 * and losing a device, and its node and admin methods.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { storeGet } from "./access.ts";
import { addNodeRoot, type AdminState, ADMIN_DESCRIBE, removeNodeRoot } from "./admin.ts";
import { audit } from "./audit.ts";
import { peerTokenRoot, tokenRef, type TokenBundle } from "./authorizer.ts";
import { HELLO_TOKEN_SLOTS } from "./hello.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { decodeValue, encodeValue, isUint, type Value } from "./cbor.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { INVITE_CODE_LEN, INVITE_RENEWED, INVITE_VALID_S, inviteCodeHash } from "./invite.ts";
import { noteFounder } from "./key-todo.ts";
import { type HeldFrom, heldDir, loadHeldFrom, loadHeldRoot, type NodeSetup, removeHeld, saveHeldFrom } from "./node.ts";
import { inspectToken, tokenExpiry } from "./roots.ts";
import { callError, invoke, isCallError, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { INVITE_DIR, issueInviteToken } from "./invites.ts";
import { bad, type InviteRecord, inviteRecordId, saveInviteRecord, loadInviteRecords } from "./invite-records.ts";
import { ADMIN_INVITE_IDS } from "./invite-admin.ts";
import { forgetDeviceRenewals, forgetInviteRedemptions } from "./invite-redeem.ts";
import { inviteLocked } from "./invite-confirm.ts";
import { inviteRenewDue } from "./invite-renew.ts";

// ---------------------------------------------------------------------------
// Own devices (EL23–EL25, step 4c.6b)

/** File of the own devices next to the records: `invites/devices` (PLANUNG IG3). */
export const INVITE_DEVICES_FILE = "devices";
/** Waiting messages to an own device (IG10): revoke a contact, report a lost device. */
export const DEVICE_OP_REVOKE = 0;
/** Waiting message: report a lost device (`node.devices.lost`). */
export const DEVICE_OP_LOST = 1;
/** IDs of the methods between own devices and to contacts (EL21). */
export const METHOD_DEVICES_REVOKE = 75;
/** `node.devices.lost [peer-id]`: an own device reports another own device as lost. */
export const METHOD_DEVICES_LOST = 76;
/** `node.invite.gone [peer-id]`: a contact learns that a device of its inviting node is lost. */
export const METHOD_INVITE_GONE = 77;

/**
 * An own device in `invites/devices`: its peer ID, its invitation root, whether it is lost,
 * and the messages still to deliver to it (`op` with the peer concerned).
 */
export type InviteDevice = { peer: PeerId; rootId: Uint8Array; lost: boolean; todo: Array<{ op: number; peer: PeerId }> };
/** Own devices and the reports to contacts still to deliver (`gone`). */
export type InviteDevices = { devices: InviteDevice[]; gone: Array<{ contact: PeerId; lost: PeerId }> };

/** `[[* [peer-id, root-id, lost, [* [op, peer-id]]]], [* [contact, lost]]]` (Appendix C). */
export function encodeInviteDevices(d: InviteDevices): Uint8Array {
	return encodeValue([d.devices.map((x) => [x.peer, x.rootId, x.lost, x.todo.map((t) => [t.op, t.peer])]), d.gone.map((g) => [g.contact, g.lost])]);
}

/** Reads the content of `invites/devices`; throws on an invalid file. */
export function decodeInviteDevices(b: Uint8Array): InviteDevices {
	const v = decodeValue(b);
	const fail = () => new Error("invalid devices file");
	const list = (x: Value | undefined): Value[] => {
		if (!Array.isArray(x)) throw fail();
		return x;
	};
	const bytes = (x: Value | undefined): Uint8Array => {
		if (!(x instanceof Uint8Array)) throw fail();
		return x;
	};
	const [devs, gone] = list(v);
	return {
		devices: list(devs).map((e) => {
			const [peer, rootId, lost, todo] = list(e);
			if (typeof lost !== "boolean") throw fail();
			return {
				peer: bytes(peer),
				rootId: bytes(rootId),
				lost,
				todo: list(todo).map((t) => {
					const [op, p] = list(t);
					if (!isUint(op) || (op !== DEVICE_OP_REVOKE && op !== DEVICE_OP_LOST)) throw fail();
					return { op, peer: bytes(p) };
				}),
			};
		}),
		gone: list(gone).map((g) => {
			const [contact, lost] = list(g);
			return { contact: bytes(contact), lost: bytes(lost) };
		}),
	};
}

/** Reads `invites/devices`; missing = none, `undefined` if it is there but cannot be read. */
export function readInviteDevices(dir: string): InviteDevices | undefined {
	try {
		return decodeInviteDevices(new Uint8Array(readFileSync(join(dir, INVITE_DIR, INVITE_DEVICES_FILE))));
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ENOENT" ? { devices: [], gone: [] } : undefined;
	}
}

/** Reads `invites/devices`; missing or broken = none. */
export const loadInviteDevices = (dir: string): InviteDevices => readInviteDevices(dir) ?? { devices: [], gone: [] };

/** Writes `invites/devices` atomically (via a temporary file), creating the directory if needed. */
export function saveInviteDevices(dir: string, d: InviteDevices): void {
	mkdirSync(join(dir, INVITE_DIR), { recursive: true, mode: 0o700 });
	const file = join(dir, INVITE_DIR, INVITE_DEVICES_FILE);
	writeFileSync(file + ".tmp", encodeInviteDevices(d), { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

/** Own devices that are not lost, without `except` (EL23: `devices` in results). */
export function ownDevices(dir: string, except?: PeerId): PeerId[] {
	return loadInviteDevices(dir)
		.devices.filter((x) => !x.lost && !(except && equalBytes(x.peer, except)))
		.map((x) => x.peer);
}

/** Changes `invites/devices` one after the other (like the records, IR3). */
function devicesLocked<T>(n: NodeSetup, f: (d: InviteDevices) => T): Promise<T> {
	return inviteLocked(n.inviteWaiting, INVITE_DEVICES_FILE, async () => {
		const dir = dirname(n.path);
		// one that cannot be read must not be replaced by an empty one: it names the lost devices
		const d = readInviteDevices(dir);
		if (!d) throw callError(CODE.internal, "invites/devices cannot be read");
		const out = f(d);
		saveInviteDevices(dir, d);
		return out;
	});
}

/** The inviting node and its own devices from a `.from`, without the lost ones (IG9). */
export function fromGroup(f: HeldFrom): PeerId[] {
	return [f.peer, ...(f.devices ?? [])].filter((p) => !(f.lost ?? []).some((l) => equalBytes(l, p)));
}

/**
 * The own tokens for a connection to `peer` (SPEC 8.7, PLANUNG EL26): first those of an
 * invitation whose inviting node or one of its own devices is `peer` (`.from`), then those
 * without such a binding, never one bound only to other nodes; at most 8 (the HELLO has room
 * for 8 refs, 4). The HELLO, `$token` and `$present` use the same choice.
 */
export function heldFor(n: NodeSetup, peer: PeerId): TokenBundle[] {
	const hd = heldDir(n.path);
	const mine: TokenBundle[] = [];
	const open: TokenBundle[] = [];
	for (const b of n.held) {
		const f = loadHeldFrom(hd, tokenRef(b.token));
		if (!f) open.push(b);
		else if (fromGroup(f).some((p) => equalBytes(p, peer))) mine.push(b);
	}
	return [...mine, ...open].slice(0, HELLO_TOKEN_SLOTS);
}

/**
 * Peers admitted without a token (PLANUNG IG9): own devices that are not lost, and for every
 * own token of an invitation the inviting node with its own devices (from `.from`), so that
 * their reports arrive (EL23, EL25). They get no rights by this.
 */
export function refreshKnownPeers(n: NodeSetup): void {
	const a = n.rpc.access;
	if (!a) return;
	const known = new Set<string>();
	for (const x of loadInviteDevices(dirname(n.path)).devices) if (!x.lost) known.add(toHex(x.peer));
	const hd = heldDir(n.path);
	for (const b of n.held) {
		const f = loadHeldFrom(hd, tokenRef(b.token));
		if (f) for (const p of fromGroup(f)) known.add(toHex(p));
	}
	a.known = known;
}

/**
 * Takes another node as an own device (EL23, PLANUNG IG2): its invitation root goes into
 * `roots` with a scope of the own `invite.groups` and no direct rights (PLANUNG ZB1), the device
 * into `invites/devices`.
 */
export async function addDevice(n: NodeSetup, peer: PeerId, rootId: Uint8Array, pqKey?: Uint8Array): Promise<void> {
	if (!addNodeRoot(n, rootId, pqKey, n.invite ? { prefixes: [], groups: [...n.invite.groups] } : undefined)) throw callError(CODE.internal, "device root does not match the profile");
	await devicesLocked(n, (d) => {
		const x = d.devices.find((e) => equalBytes(e.peer, peer));
		if (x) Object.assign(x, { rootId: rootId.slice(), lost: false });
		else d.devices.push({ peer: peer.slice(), rootId: rootId.slice(), lost: false, todo: [] });
	});
	// with an own device this node is none that comes into a network through somebody else (2.6)
	noteFounder(dirname(n.path), n.keyTodo);
	refreshKnownPeers(n);
	if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: "device" });
}

/** `devices` of a result: list of peer IDs, otherwise none. */
export function devicesArg(v: Value | undefined): PeerId[] {
	if (!Array.isArray(v)) return [];
	return v.filter((p): p is Uint8Array => {
		if (!(p instanceof Uint8Array)) return false;
		try {
			parsePeerId(p);
			return true;
		} catch {
			return false;
		}
	});
}

const peerArg = (v: Value | undefined): PeerId => {
	if (!(v instanceof Uint8Array)) throw bad("[peer-id]");
	try {
		parsePeerId(v);
	} catch {
		throw bad("not a valid peer ID");
	}
	return v;
};

/** The caller must be an own device that is not lost (EL24, EL25). */
function ownDeviceCaller(n: NodeSetup, peer: PeerId | undefined): InviteDevice {
	const x = peer && loadInviteDevices(dirname(n.path)).devices.find((e) => equalBytes(e.peer, peer) && !e.lost);
	if (!x) throw callError(CODE.forbidden, "not an own device");
	return x;
}

/**
 * Renewing for a token of another own device (EL24, PLANUNG IG5): the caller presented the
 * token `ref` of the invitation root of an own device that is not lost; it is due when at
 * most a third of the longest validity (90 days) is left. The new token comes from the own
 * root with the token's groups inside the own `invite.groups`, `anywhere` and 90 days, in a
 * record of its own (uses 0, the code never shown, flag `INVITE_RENEWED`). It is given on the
 * word of that device: if one of the own devices is lost, it goes (`loseDevice`).
 */
export async function renewForDevice(n: NodeSetup, peer: PeerId, ref: Uint8Array, nowS: number): Promise<TokenBundle> {
	const none = () => callError(CODE.forbidden, "no redemption");
	const root = n.inviteRoot!;
	const rootId = peerTokenRoot(n.authorizer, peer, ref);
	const dev = rootId && loadInviteDevices(dirname(n.path)).devices.find((x) => !x.lost && equalBytes(x.rootId, rootId));
	const old = n.rpc.access ? storeGet(n.rpc.access.store, ref) : undefined;
	if (!dev || !old) throw none();
	const info = await inspectToken(old.token, dev.rootId);
	const exp = tokenExpiry(info)?.getTime();
	if (exp === undefined) throw none();
	if (!inviteRenewDue(Math.floor(exp / 1000), INVITE_VALID_S.max, nowS)) throw callError(CODE.forbidden, "not due");
	const groups = [...(info.blocks[0]?.code ?? "").matchAll(/group\("([^"]+)"\)/g)].map((m) => m[1]!).filter((g) => n.invite!.groups.includes(g));
	if (groups.length === 0) throw none();
	const validS = INVITE_VALID_S.default;
	const issued = await issueInviteToken(root, { holder: peer, groups, validS }, nowS);
	const tok = { token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) };
	const r: InviteRecord = {
		codeHash: inviteCodeHash(new Uint8Array(randomBytes(INVITE_CODE_LEN))),
		groups,
		uses: 0,
		expires: nowS,
		validS,
		flags: INVITE_RENEWED,
		anywhere: true,
		created: nowS,
		label: null,
		net: null,
		redeemed: [{ peer: peer.slice(), time: nowS, until: nowS + validS, tokens: [tok] }],
	};
	saveInviteRecord(dirname(n.path), r);
	if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: `renew ${inviteRecordId(r)}` });
	return { token: tok.token, ...(tok.seal ? { seal: tok.seal, rootPqKey: root.mldsa!.publicKey } : {}) };
}

/** Contacts: peers of the own records that are no own devices (EL25 (4)). */
function contactsOf(dir: string, d: InviteDevices, self: PeerId): PeerId[] {
	const out: PeerId[] = [];
	for (const r of loadInviteRecords(dir)) {
		for (const x of r.redeemed) {
			if (equalBytes(x.peer, self) || d.devices.some((e) => equalBytes(e.peer, x.peer)) || out.some((p) => equalBytes(p, x.peer))) continue;
			out.push(x.peer);
		}
	}
	return out;
}

/**
 * A device is lost (EL25, PLANUNG IG7): (1) its root leaves `roots` and own tokens of it
 * leave `held/`, it is marked lost; (2) with `tellDevices` the other own devices get
 * `node.devices.lost` (waiting until reachable); (3) the own tokens for it are revoked, and
 * so is every token this node gave for a token of another own device (EL24): a thief with the
 * device could have asked for them, for a key pair of its own, and nobody knows for which.
 * Every own device does that when it hears of the loss, so a token got from one of them with
 * such a token goes as well; (4) every contact gets `node.invite.gone`, also those whose
 * tokens went in (3): they need a new invitation. Returns the number of revocation entries.
 */
export async function loseDevice(n: NodeSetup, peer: PeerId, tellDevices: boolean): Promise<number> {
	const dir = dirname(n.path);
	const rootId = await devicesLocked(n, (d) => {
		const x = d.devices.find((e) => equalBytes(e.peer, peer));
		if (!x || x.lost) return undefined;
		x.lost = true;
		x.todo = [];
		if (tellDevices) for (const o of d.devices) if (!o.lost) o.todo.push({ op: DEVICE_OP_LOST, peer: peer.slice() });
		return x.rootId;
	});
	if (!rootId) return 0;
	removeNodeRoot(n, rootId);
	const hd = heldDir(n.path);
	for (const b of [...n.held]) {
		const ref = tokenRef(b.token);
		const r = loadHeldRoot(hd, ref);
		if (r && equalBytes(r, rootId)) {
			removeHeld(hd, ref);
			n.held.splice(n.held.indexOf(b), 1);
		}
	}
	const revoked = forgetInviteRedemptions(n, peer)[1];
	const [renewed, renewals] = forgetDeviceRenewals(n);
	await devicesLocked(n, (d) => {
		// who had renewed here is in no record any more, and hears of the loss like the other contacts
		const more = renewed.filter((p) => !equalBytes(p, n.identity.peerId) && !d.devices.some((e) => equalBytes(e.peer, p)));
		for (const c of [...contactsOf(dir, d, n.identity.peerId), ...more]) {
			if (!d.gone.some((g) => equalBytes(g.contact, c) && equalBytes(g.lost, peer))) d.gone.push({ contact: c, lost: peer.slice() });
		}
	});
	refreshKnownPeers(n);
	if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: renewed.length > 0 ? `lost, ${renewed.length} renewed for a device revoked` : "lost" });
	return revoked + renewals;
}

/** A contact's own tokens are revoked on one device: the others get it too (EL24, IG6). */
export async function tellRevoked(n: NodeSetup, peers: PeerId[]): Promise<void> {
	if (peers.length === 0) return;
	await devicesLocked(n, (d) => {
		for (const p of peers) {
			if (d.devices.some((e) => equalBytes(e.peer, p))) continue;
			for (const o of d.devices) if (!o.lost) o.todo.push({ op: DEVICE_OP_REVOKE, peer: p.slice() });
		}
	});
}

/** Number of messages still to deliver (devices and contacts). */
function waitingCount(d: InviteDevices): number {
	return d.devices.reduce((k, x) => k + (x.lost ? 0 : x.todo.length), 0) + d.gone.length;
}

/**
 * Delivers waiting messages over open connections (PLANUNG IG10): `node.devices.revoke` and
 * `.lost` to own devices, `node.invite.gone` to contacts. A refusal (4xx) also ends the
 * message, a lost connection keeps it for the next contact. Returns how many were delivered.
 */
export async function syncInvites(n: NodeSetup, conns: Iterable<RpcConn>): Promise<number> {
	const d = loadInviteDevices(dirname(n.path));
	if (waitingCount(d) === 0) return 0;
	const list = [...conns];
	const open = (p: PeerId) => list.find((c) => !c.closed && c.peer && equalBytes(c.peer, p));
	const done: Array<{ to: PeerId; op: number; peer: PeerId }> = [];
	const send = async (to: PeerId, method: number, op: number, peer: PeerId) => {
		const c = open(to);
		if (!c) return false;
		try {
			await invoke(c, method, [peer], AbortSignal.timeout(10_000));
		} catch (e) {
			if (!isCallError(e) || e.callCode < 400 || e.callCode >= 500 || e.callCode === CODE.tooMany) return false;
		}
		done.push({ to, op, peer });
		return true;
	};
	for (const x of d.devices) {
		if (x.lost) continue;
		for (const t of x.todo) if (!(await send(x.peer, t.op === DEVICE_OP_LOST ? METHOD_DEVICES_LOST : METHOD_DEVICES_REVOKE, t.op, t.peer))) break;
	}
	for (const g of d.gone) await send(g.contact, METHOD_INVITE_GONE, -1, g.lost);
	if (done.length === 0) return 0;
	await devicesLocked(n, (cur) => {
		for (const m of done) {
			if (m.op < 0) cur.gone = cur.gone.filter((g) => !(equalBytes(g.contact, m.to) && equalBytes(g.lost, m.peer)));
			else {
				const x = cur.devices.find((e) => equalBytes(e.peer, m.to));
				if (x) x.todo = x.todo.filter((t) => !(t.op === m.op && equalBytes(t.peer, m.peer)));
			}
		}
	});
	return done.length;
}

/**
 * `node.devices.revoke [peer-id]` (75), `node.devices.lost [peer-id]` (76) for own devices
 * and `node.invite.gone [peer-id]` (77) for contacts (EL24, EL25, PLANUNG IG6–IG8). Every
 * admitted peer may call them; each checks the caller itself (`403`).
 */
export function inviteDeviceMethods(n: NodeSetup, ids = ADMIN_INVITE_IDS): ServiceMethod[] {
	const dir = dirname(n.path);
	const one = (args: Value[]) => {
		if (args.length !== 1) throw bad("[peer-id]");
		return peerArg(args[0]);
	};
	const devices: ServiceMethod[] = !n.invite || !n.inviteRoot
		? []
		: [
				{
					name: "node.devices.revoke",
					id: ids.devicesRevoke,
					describe: { desc: "an own device revokes a contact here too", args: { t: "tuple", elems: [{ t: "bytes", desc: "peer-id" }] }, result: { t: "uint", desc: "revocation entries" } },
					handler: (c) => {
						ownDeviceCaller(n, c.peer);
						const peer = one(c.args);
						if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: "device revoke" });
						return forgetInviteRedemptions(n, peer)[1];
					},
				},
				{
					name: "node.devices.lost",
					id: ids.devicesLost,
					describe: { desc: "an own device reports another own device lost", args: { t: "tuple", elems: [{ t: "bytes", desc: "peer-id" }] }, result: { t: "null" } },
					handler: async (c) => {
						ownDeviceCaller(n, c.peer);
						const peer = one(c.args);
						if (equalBytes(peer, n.identity.peerId)) throw bad("cannot report this node lost");
						const x = loadInviteDevices(dir).devices.find((e) => equalBytes(e.peer, peer));
						if (!x) throw callError(CODE.notFound, "unknown device");
						if (equalBytes(peer, c.peer!)) throw bad("cannot report the caller lost");
						await loseDevice(n, peer, false);
						n.onLost?.(peer, false);
						return null;
					},
				},
			];
	return [
		...devices,
		{
			name: "node.invite.gone",
			id: ids.inviteGone,
			describe: { desc: "a device of the inviting node reports another of them lost", args: { t: "tuple", elems: [{ t: "bytes", desc: "peer-id" }] }, result: { t: "null" } },
			handler: (c) => {
				const peer = one(c.args);
				const caller = c.peer;
				const hd = heldDir(n.path);
				const files = n.held.map((b) => ({ ref: tokenRef(b.token), f: loadHeldFrom(hd, tokenRef(b.token)) }));
				const has = (g: PeerId[], p: PeerId) => g.some((x) => equalBytes(x, p));
				const ok = caller && !equalBytes(caller, peer) && files.some(({ f }) => f && has(fromGroup(f), caller) && has(fromGroup(f), peer));
				if (!ok) throw callError(CODE.forbidden, "not a device of your inviting node");
				for (const { ref, f } of files) {
					if (!f || !has([f.peer, ...(f.devices ?? [])], peer) || has(f.lost ?? [], peer)) continue;
					saveHeldFrom(hd, ref, { ...f, lost: [...(f.lost ?? []), peer.slice()] });
				}
				forgetInviteRedemptions(n, peer);
				refreshKnownPeers(n);
				if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: "gone" });
				return null;
			},
		},
	];
}

/** admin.invites.lost [peer-id] (78) and admin.invites.devices [] (79) (EL25, IG7, IG12). */
export function adminDeviceMethods(n: NodeSetup, s: AdminState, ids: typeof ADMIN_INVITE_IDS): ServiceMethod[] {
	const dir = dirname(n.path);
	return [
		{
			name: "admin.invites.lost",
			id: ids.lost,
			describe: ADMIN_DESCRIBE["admin.invites.lost"]!,
			handler: async (c) => {
				if (c.args.length !== 1) throw bad("[peer-id]");
				const peer = peerArg(c.args[0]);
				const x = loadInviteDevices(dir).devices.find((e) => equalBytes(e.peer, peer));
				if (!x) throw callError(CODE.notFound, "unknown device");
				if (x.lost) throw bad("device already lost");
				const revoked = await loseDevice(n, peer, true);
				let renewed = false;
				try {
					renewed = n.onLost?.(peer, true) ?? false;
				} finally {
					// the others hear of the loss, also if the key could not be renewed here
					await syncInvites(n, s.conns.keys());
				}
				return { revoked, waiting: waitingCount(loadInviteDevices(dir)), renewed };
			},
		},
		{
			name: "admin.invites.devices",
			id: ids.devices,
			describe: ADMIN_DESCRIBE["admin.invites.devices"]!,
			handler: (c) => {
				if (c.args.length !== 0) throw bad("[]");
				return loadInviteDevices(dir).devices.map((x) => ({ peer: x.peer, root: x.rootId, lost: x.lost, waiting: x.lost ? 0 : x.todo.length }));
			},
		},
	];
}
