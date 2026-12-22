/**
 * Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
 * invites/root.seed (EL2), records in invites/<id> (EL5), tokens of the invitation root
 * (EL13) and admin.invites.ls/create/remove/root (EL21). Same formats as go/invites.go and
 * rust/src/invites.rs (vectors/invite.json).
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleFromValue, bundleValue, storeGet, storePut } from "./access.ts";
import { addNodeRoot, type AdminState, ADMIN_DESCRIBE, type Feed, follow, push, removeNodeRoot } from "./admin.ts";
import { audit } from "./audit.ts";
import { addToken, checkForeignToken, peerTokenRoot, revoke, tokenRef, type TokenBundle } from "./authorizer.ts";
import { HELLO_TOKEN_SLOTS } from "./hello.ts";
import { tokenRevocationIds } from "./biscuit.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { type InviteConfig, parseSeedFile } from "./config.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import {
	fitInvite,
	INVITE_CODE_LEN,
	INVITE_CONFIRM,
	INVITE_DEVICE,
	INVITE_EXPIRES_S,
	INVITE_MUTUAL,
	INVITE_VALID_S,
	inviteCodeHash,
	inviteSas,
	inviteSasText,
	parseInvite,
	type Invite,
	MAX_INVITE_CHARS,
	MAX_INVITE_GROUPS,
	MAX_INVITE_LABEL,
	MAX_INVITE_USES,
} from "./invite.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { KIND, METHOD } from "./manifest.ts";
import { type HeldFrom, heldDir, keepForeignToken, loadHeldFrom, loadHeldRoot, type NodeSetup, removeHeld, saveHeldFrom } from "./node.ts";
import { addRevocation, revocationsSince } from "./revocations.ts";
import { createRoot, inspectToken, type IssuedToken, issueTokenCode, NAME_PATTERN, parseRootIdText, type Root, rootIdText, signRevocation, tokenExpiry } from "./roots.ts";
import { admitIfTokens, callError, type InviteHook, invoke, isCallError, type RpcConn, type ServiceMethod } from "./rpc.ts";
import type { Profile } from "./identity.ts";

/** Folder of the invitation root and the records next to node.json. */
export const INVITE_DIR = "invites";
/** Seed of the invitation root in INVITE_DIR (EL2). */
export const INVITE_ROOT_FILE = "root.seed";

const bad = (msg: string) => callError(CODE.badRequest, msg);
const isName = (g: unknown): g is string => typeof g === "string" && g !== "" && NAME_PATTERN.test(g);
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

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
};

/**
 * Authority block of an invitation token (EL13): holder, one group fact per group, the
 * expiry and (without anywhere) the node check, in this order.
 */
export function inviteTokenCode(g: InviteGrant, nowS: number): string {
	parsePeerId(g.holder);
	if (g.groups.length === 0 || !(g.validS > 0) || g.validS > INVITE_VALID_S.max) throw new Error("invite token needs groups and a validity of at most 90 days");
	const lines = [`holder(hex:${toHex(g.holder)});`];
	for (const x of g.groups) {
		if (!isName(x)) throw new Error(`name not allowed: ${JSON.stringify(x)}`);
		lines.push(`group("${x}");`);
	}
	lines.push(`check if time($t), $t < ${new Date((nowS + g.validS) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")};`);
	if (g.node) lines.push(`check if node(hex:${toHex(parsePeerId(g.node))});`);
	return lines.join("\n");
}

/** Issues a token of the invitation root (EL13); in profile `pq` with seal. */
export async function issueInviteToken(root: Root, g: InviteGrant, nowS: number): Promise<IssuedToken> {
	return issueTokenCode(root, inviteTokenCode(g, nowS));
}

// ---------------------------------------------------------------------------
// Records (EL5, EL18)

/** One redemption (filled from step 4c.4): peer ID of B, time and expiry of its tokens, comparison number, tokens. */
export type InviteRedemption = { peer: PeerId; time: number; sas: number; until: number; tokens: Array<{ token: Uint8Array; seal?: Uint8Array }> };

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
};

/** ID of a record: the first 8 bytes of the code hash as 16 hex characters (EL5). */
export function inviteRecordId(r: InviteRecord): string {
	return toHex(r.codeHash.subarray(0, 8));
}

/** CBOR [code-hash, groups, uses, expires, valid-s, flags, anywhere, created, label / null, net / null, [* [peer, time, sas, until, [* [token, ? seal]]]]]. */
export function encodeInviteRecord(r: InviteRecord): Uint8Array {
	const red: Value[] = r.redeemed.map((x) => [x.peer, x.time, x.sas, x.until, x.tokens.map((t) => (t.seal ? [t.token, t.seal] : [t.token]))]);
	return encodeValue([r.codeHash, r.groups, r.uses, r.expires, r.validS, r.flags, r.anywhere, r.created, r.label, r.net, red]);
}

const badRecord = () => new Error("invalid invite record");

/** Reads a record strictly: deterministic CBOR, types and lengths as in encodeInviteRecord. */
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
	if (!equalBytes(again, b) || !Array.isArray(v) || v.length !== 11) throw badRecord();
	const [codeHash, groups, uses, expires, validS, flags, anywhere, created, label, net, red] = v;
	if (!(codeHash instanceof Uint8Array) || codeHash.length !== 32) throw badRecord();
	if (!Array.isArray(groups) || groups.length === 0 || groups.length > MAX_INVITE_GROUPS || !groups.every(isName)) throw badRecord();
	if (!isUint(uses) || !isUint(expires) || !isUint(validS) || !isUint(flags) || typeof anywhere !== "boolean" || !isUint(created)) throw badRecord();
	if ((label !== null && typeof label !== "string") || (net !== null && typeof net !== "string") || !Array.isArray(red)) throw badRecord();
	const redeemed = red.map((e): InviteRedemption => {
		if (!Array.isArray(e) || e.length !== 5) throw badRecord();
		const [peer, time, sas, until, toks] = e;
		if (!(peer instanceof Uint8Array) || !isUint(time) || !isUint(sas) || !isUint(until) || !Array.isArray(toks)) throw badRecord();
		try {
			parsePeerId(peer);
		} catch {
			throw badRecord();
		}
		const tokens = toks.map((t) => {
			if (!Array.isArray(t) || t.length < 1 || t.length > 2 || !(t[0] instanceof Uint8Array)) throw badRecord();
			if (t.length === 1) return { token: t[0] };
			if (!(t[1] instanceof Uint8Array)) throw badRecord();
			return { token: t[0], seal: t[1] };
		});
		return { peer, time, sas, until, tokens };
	});
	return { codeHash, groups: groups as string[], uses, expires, validS, flags, anywhere, created, label: label as string | null, net: net as string | null, redeemed };
}

const INVITE_ID = /^[0-9a-f]{16}$/;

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

/** The invitation can no longer be redeemed and none of its tokens is valid any more; then the record is deleted (EL19). */
export function inviteRecordDone(r: InviteRecord, nowS: number): boolean {
	if (r.expires > nowS && r.uses > 0) return false;
	return !r.redeemed.some((x) => x.until > nowS);
}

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
 * (at most 300 characters from the candidates, EL7). The code exists only in the text.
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
	const expiresS = def(c.expiresS, INVITE_EXPIRES_S, "expiresS");
	const validS = def(c.validS, INVITE_VALID_S, "validS");
	const label = c.label ?? "";
	if (new TextEncoder().encode(label).length > MAX_INVITE_LABEL) throw bad(`args[0].label: at most ${MAX_INVITE_LABEL} bytes`);
	let flags = 0;
	if (c.confirm ?? cfg.confirm) flags |= INVITE_CONFIRM;
	if (c.mutual || c.device) flags |= INVITE_MUTUAL;
	if (c.device) flags |= INVITE_DEVICE;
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
		redeemed: r.redeemed.map((x) => ({ peer: x.peer, time: x.time, until: x.until, sas: inviteSasText(x.sas) })),
	};
}

/**
 * Addresses for a new invitation in this order (EL7): with reachability private or unknown
 * first the relays with a held reservation, then the addresses of the own record.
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
	return [...out, ...s.reach.addrs];
}

// ---------------------------------------------------------------------------
// Admin API (EL21)

/** IDs of admin.invites.* (PLANUNG EL21). */
export const ADMIN_INVITE_IDS = { renew: 66, ls: 67, create: 68, remove: 69, revoke: 70, pending: 71, confirm: 72, accept: 73, root: 74, devicesRevoke: 75, devicesLost: 76, inviteGone: 77, lost: 78, devices: 79 };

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

/** Reads the record `invites/<id>` for an admin method: 400 for a bad ID, 404 if missing. */
function recordArg(dir: string, id: Value | undefined): InviteRecord | undefined {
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

/**
 * admin.invites.ls, .create, .remove, .revoke, .pending, .confirm, .accept and .root of a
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
			const { record, text } = createInvite(dir, n.invite, n.identity.peerId, n.handshake.appKey, inviteCandidates(s), c, nowS());
			return { id: inviteRecordId(record), text, expires: record.expires };
		}),
		method("admin.invites.remove", ids.remove, 1, "[id]", (a) => {
			const r = recordArg(dir, a[0]);
			const now = nowS();
			if (r && r.redeemed.some((x) => x.until > now)) throw bad("redeemed: revoke it instead");
			rmSync(join(dir, INVITE_DIR, a[0] as string), { force: true });
			return null;
		}),
		method("admin.invites.revoke", ids.revoke, [1, 2], "[id, ? peer-id]", async (a) => {
			const r = recordArg(dir, a[0]);
			let peer: Uint8Array | undefined;
			if (a.length > 1) {
				if (!(a[1] instanceof Uint8Array)) throw bad("peer-id must be bstr");
				try {
					parsePeerId(a[1]);
				} catch {
					throw bad("not a valid peer ID");
				}
				peer = a[1];
			}
			if (!r) throw bad("invalid invite record");
			if (peer && !r.redeemed.some((x) => equalBytes(x.peer, peer))) throw callError(CODE.notFound, "peer did not redeem this invitation");
			const peers = r.redeemed.filter((x) => !peer || equalBytes(x.peer, peer)).map((x) => x.peer);
			const count = revokeRedemptions(n, r, (x) => !peer || equalBytes(x.peer, peer));
			storeInviteRecord(dir, r, nowS());
			// the other own devices revoke them too (EL24)
			await tellRevoked(n, peers);
			await syncInvites(n, s.conns.keys());
			return count;
		}),
		method("admin.invites.accept", ids.accept, [1, 2], "[invite-text, ? back-groups]", async (a) => {
			const [text, back] = a;
			if (typeof text !== "string") throw bad("invite-text must be tstr");
			if (back !== undefined && (!Array.isArray(back) || !back.every(isName))) throw bad("back-groups must be a list of group names");
			if (!dial) throw callError(CODE.unreachable, "node cannot dial");
			const r = await acceptInviteWith({ dial, setup: n }, text, back === undefined ? {} : { backGroups: back as string[] });
			return { peer: r.peer, root: r.rootId, ref: r.ref, sas: inviteSasText(r.sas), back: r.back, device: r.device };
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
		...inviteDeviceMethods(n, ids),
		...adminDeviceMethods(n, s, ids),
	];
}

// ---------------------------------------------------------------------------
// Redeeming at A: $invite (EL9–EL12, step 4c.4)

/** Brakes of `$invite` (EL11, SPEC 9.2): fixed, not in `limits`. */
export const INVITE_LIMITS = {
	/** failed attempts per IPv4 address, IPv6 /64 or relay peer … */
	failures: 5,
	/** … within this window (ms), then 429 until it ends */
	windowMs: 600_000,
	/** redemptions at the same time in the node */
	concurrent: 4,
	/** attempts per minute in the node */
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

type Brake = { fails: Map<string, { start: number; n: number }>; running: number; minute: { start: number; n: number } };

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

// ---------------------------------------------------------------------------
// Confirmation (EL14, step 4c.5)

/** How long `$invite` waits for a human (PLANUNG IC2): ends before the rest of 120 s. */
export const INVITE_CONFIRM_MS = 110_000;

/** A redemption waiting for confirmation (`admin.invites.pending`). */
export type InvitePending = { id: string; peer: PeerId; label: string | null; groups: string[]; sas: number; since: number };

/** Waiting redemptions of a node and who watches them (hook, live streams). */
export type InviteWaiting = {
	waiting: Map<string, { p: InvitePending; decide: (ok: boolean) => void }>;
	watchers: Set<(p: InvitePending, end?: number) => void>;
	/** One change of a record at a time (redeeming, renewing), keyed by its id. */
	locks: Map<string, Promise<unknown>>;
};

export function createInviteWaiting(): InviteWaiting {
	return { waiting: new Map(), watchers: new Set(), locks: new Map() };
}

/** Runs `f` after all earlier changes of the record `id` (EL10, PLANUNG IR2). */
function inviteLocked<T>(w: InviteWaiting, id: string, f: () => Promise<T>): Promise<T> {
	const run = (w.locks.get(id) ?? Promise.resolve()).then(f);
	const settled = run.catch(() => {});
	w.locks.set(id, settled);
	void settled.then(() => {
		if (w.locks.get(id) === settled) w.locks.delete(id);
	});
	return run;
}

const pendingKey = (id: string, peer: Uint8Array) => `${id}/${toHex(peer)}`;

/** Item of admin.invites.pending; `end` only in the live stream, when it is decided or over. */
export function invitePendingValue(p: InvitePending, end?: number): Value {
	const v: { [k: string]: Value } = { id: p.id, peer: p.peer, label: p.label, groups: p.groups, sas: inviteSasText(p.sas), since: p.since };
	if (end !== undefined) v.end = end;
	return v;
}

/** Decides a waiting redemption; `false` if none waits (admin.invites.confirm, `onInvite`). */
export function confirmInvite(w: InviteWaiting, id: string, peer: Uint8Array, ok: boolean): boolean {
	const e = w.waiting.get(pendingKey(id, peer));
	if (!e) return false;
	e.decide(ok);
	return true;
}

/** Waits for a decision on `p`, at most `ms` and while the call runs; without one it is a refusal. */
function waitConfirm(w: InviteWaiting, p: InvitePending, ms: number, signal?: AbortSignal): Promise<boolean> {
	const key = pendingKey(p.id, p.peer);
	return new Promise<boolean>((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const decide = (ok: boolean) => {
			if (w.waiting.get(key)?.decide !== decide) return;
			clearTimeout(timer);
			w.waiting.delete(key);
			for (const f of w.watchers) f(p, Date.now());
			resolve(ok);
		};
		// a second redemption of the same peer replaces the first
		w.waiting.get(key)?.decide(false);
		w.waiting.set(key, { p, decide });
		timer = setTimeout(() => decide(false), ms);
		signal?.addEventListener("abort", () => decide(false), { once: true });
		for (const f of w.watchers) f(p);
	});
}

/** Options of the `$invite` handler; tests shorten the wait. */
export type InviteHookOptions = { now?: () => number; confirmMs?: number };

/**
 * The handler of `$invite` for a node with `invite` (EL9–EL11, EL13–EL15, EL19): order
 * arguments, brake, code hash, expiry, uses, `back`, confirmation, issue. The same peer gets
 * its token again without a new use while the record exists. Checks and issuing of one
 * invitation run one after the other, so of two with `uses: 1` exactly one wins; the wait
 * for a human runs outside, and after it the record is checked again.
 */
export function createInviteHook(n: NodeSetup, o: InviteHookOptions = {}): InviteHook {
	const now = o.now ?? Date.now;
	const confirmMs = o.confirmMs ?? INVITE_CONFIRM_MS;
	const dir = dirname(n.path);
	const brake: Brake = { fails: new Map(), running: 0, minute: { start: 0, n: 0 } };
	const locked = <T>(id: string, f: () => Promise<T>): Promise<T> => inviteLocked(n.inviteWaiting, id, f);
	const log = (peer: PeerId, detail: string) => {
		if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail });
	};
	const tooMany = (peer: PeerId) => {
		log(peer, "rate");
		return callError(CODE.tooMany, INVITE_TOO_MANY);
	};
	return async ({ peer, from, args, signal }) => {
		const { code, back } = inviteArgs(args);
		const t = now();
		const f = brake.fails.get(from);
		if (f && t - f.start >= INVITE_LIMITS.windowMs) brake.fails.delete(from);
		if ((brake.fails.get(from)?.n ?? 0) >= INVITE_LIMITS.failures) throw tooMany(peer);
		if (brake.running >= INVITE_LIMITS.concurrent) throw tooMany(peer);
		if (t - brake.minute.start >= 60_000) brake.minute = { start: t, n: 0 };
		if (brake.minute.n >= INVITE_LIMITS.perMinute) throw tooMany(peer);
		brake.minute.n++;
		const refuse = (reason: string) => {
			const e = brake.fails.get(from);
			if (e) e.n++;
			else brake.fails.set(from, { start: t, n: 1 });
			log(peer, reason);
			return callError(CODE.forbidden, INVITE_REFUSED);
		};
		const hash = inviteCodeHash(code);
		const id = toHex(hash.subarray(0, 8));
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
				let r: InviteRecord;
				try {
					r = decodeInviteRecord(new Uint8Array(readFileSync(join(dir, INVITE_DIR, id))));
				} catch {
					throw refuse("unknown");
				}
				if (!timingSafeEqual(r.codeHash, hash)) throw refuse("unknown");
				const nowS = Math.floor(now() / 1000);
				// without the bit mutual, back is ignored (EL15)
				const b = (r.flags & INVITE_MUTUAL) !== 0 ? back : undefined;
				const device = (r.flags & INVITE_DEVICE) !== 0 ? b : undefined;
				const again = r.redeemed.find((x) => equalBytes(x.peer, peer) && x.until > nowS && x.tokens.length > 0);
				if (again) {
					if (b) keepBack(n, b);
					log(peer, `ok ${id}`);
					return { done: result(again.tokens.at(-1)!), ...(device ? { device } : {}) };
				}
				if (r.expires <= nowS) throw refuse(`expired ${id}`);
				if (r.uses <= 0) throw refuse(`used ${id}`);
				if (b) checkBack(n, b);
				// an own device brings its invitation root (EL23)
				if (r.flags & INVITE_DEVICE && !b) throw bad("device needs back");
				if (r.flags & INVITE_CONFIRM && !confirmed) return { wait: r };
				const issued = await issueInviteToken(root, { holder: peer, groups: r.groups, ...(r.anywhere ? {} : { node: n.identity.peerId }), validS: r.validS }, nowS);
				const tok = { token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) };
				r.uses--;
				r.redeemed.push({ peer: peer.slice(), time: nowS, sas: inviteSas(code, n.identity.peerId, peer), until: nowS + r.validS, tokens: [tok] });
				saveInviteRecord(dir, r);
				if (b) keepBack(n, b);
				log(peer, `ok ${id}`);
				return { done: result(tok), ...(device ? { device } : {}) };
			});
		// the roots are swapped outside the lock of the record (EL23)
		const finish = async (s: Done) => {
			if (s.device) await addDevice(n, peer, s.device.rootId, s.device.bundle.rootPqKey);
			return s.done;
		};
		brake.running++;
		try {
			const first = await step(false);
			if ("done" in first) return await finish(first);
			const r = first.wait;
			const p: InvitePending = { id, peer: peer.slice(), label: r.label, groups: r.groups, sas: inviteSas(code, n.identity.peerId, peer), since: now() };
			if (!(await waitConfirm(n.inviteWaiting, p, confirmMs, signal))) throw refuse(`declined ${id}`);
			const second = await step(true);
			if ("done" in second) return await finish(second);
			throw refuse(`declined ${id}`);
		} finally {
			brake.running--;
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
 * redemption), taken over at once, then the redemptions leave the record. Returns the
 * number of entries.
 */
export function revokeRedemptions(n: NodeSetup, r: InviteRecord, which: (x: InviteRedemption) => boolean): number {
	const root = n.inviteRoot;
	const store = n.rpc.revocations;
	if (!root || !store) return 0;
	let seq = revocationsSince(store, root.rootId, 0).maxSeq ?? 0;
	let count = 0;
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

/** Redemptions of a peer, for admin.privacy.export (EL19): `{id, label, time, until, sas}`. */
export function inviteRedemptionsOf(dir: string, peer: PeerId): Value[] {
	const out: Value[] = [];
	for (const r of loadInviteRecords(dir)) {
		for (const x of r.redeemed) {
			if (equalBytes(x.peer, peer)) out.push({ id: inviteRecordId(r), label: r.label, time: x.time, until: x.until, sas: inviteSasText(x.sas) });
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

// ---------------------------------------------------------------------------
// Accepting at B (EL16, step 4c.4)

/**
 * What acceptInvite gives back; `conn` is the connection to A, B is admitted there. In a
 * running node it is the node's preferred connection (connection manager): do not close it.
 * `sas` is the comparison number (EL14); `back` whether A got a counter-token (EL15).
 */
export type InviteAccepted = { conn: RpcConn; peer: PeerId; rootId: Uint8Array; ref: Uint8Array; bundle: TokenBundle; sas: number; back: boolean; device: boolean; devices: PeerId[] };

/** What accepting needs of the running node. */
export type InviteAcceptor = {
	dial: (peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal) => Promise<RpcConn>;
	setup: NodeSetup;
};

/** Options of accepting: groups of the counter-token for A (EL15, only with the bit mutual). */
export type InviteAcceptOptions = { backGroups?: string[]; signal?: AbortSignal };

/**
 * The counter-token for A (EL15, PLANUNG IC4): issued with the own invitation root, kept in
 * a record of its own in `invites/` (bit mutual, no uses, the code never shown), so that
 * `admin.invites.ls`, `.revoke` and privacy see it. A still valid one with the same groups
 * is used again. Returns the record and whether it is new.
 */
async function backToken(n: NodeSetup, a: PeerId, groups: string[], sas: number, nowS: number, device: boolean): Promise<{ r: InviteRecord; fresh: boolean }> {
	const dir = dirname(n.path);
	// for an own device the token holds on all own devices (EL23)
	const flags = device ? INVITE_MUTUAL | INVITE_DEVICE : INVITE_MUTUAL;
	for (const r of loadInviteRecords(dir)) {
		const x = r.redeemed.find((x) => equalBytes(x.peer, a) && x.until > nowS && x.tokens.length > 0);
		if (r.flags === flags && r.uses === 0 && x && r.groups.join(",") === groups.join(",")) return { r, fresh: false };
	}
	const code = new Uint8Array(randomBytes(INVITE_CODE_LEN));
	const validS = INVITE_VALID_S.default;
	const issued = await issueInviteToken(n.inviteRoot!, { holder: a, groups, ...(device ? {} : { node: n.identity.peerId }), validS }, nowS);
	const r: InviteRecord = {
		codeHash: inviteCodeHash(code),
		groups,
		uses: 0,
		expires: nowS,
		validS,
		flags,
		anywhere: device,
		created: nowS,
		label: null,
		net: null,
		redeemed: [{ peer: a.slice(), time: nowS, sas, until: nowS + validS, tokens: [{ token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) }] }],
	};
	saveInviteRecord(dir, r);
	return { r, fresh: true };
}

/** Groups of the counter-token: names from the own `invite.groups` (EL15). */
function backGroupsArg(n: NodeSetup, groups: string[]): string[] {
	if (!n.invite || !n.inviteRoot) throw bad("invitations are off (no invite in node.json)");
	if (groups.length === 0 || groups.length > MAX_INVITE_GROUPS) throw bad(`back-groups: 1 to ${MAX_INVITE_GROUPS} groups`);
	groups.forEach((g, i) => {
		if (groups.indexOf(g) !== i) throw bad(`back-groups[${i}]: duplicate`);
		if (!n.invite!.groups.includes(g)) throw bad(`back-groups[${i}]: scope`);
	});
	return groups;
}

/**
 * Accepts an invitation (EL9, EL14–EL16): dials A with the own identity and tokens (D4),
 * calls `$invite` with the code (with the bit mutual and `backGroups` also with a
 * counter-token), checks the token (precheck, signature with the key from the root ID, seal
 * in profile pq, holder = own peer ID) and keeps it in `held/` with `held/<token-ref>.root`.
 * Errors of A come back unchanged (`403 invite`, `429`, `404`); then a new counter-token is
 * revoked again.
 */
export async function acceptInviteWith(o: InviteAcceptor, text: string, opts: InviteAcceptOptions = {}): Promise<InviteAccepted> {
	const { signal } = opts;
	let inv: Invite;
	try {
		inv = parseInvite(text);
	} catch (e) {
		throw bad(e instanceof Error ? e.message : "invalid invite");
	}
	const n = o.setup;
	if (inv.net !== undefined && inv.net !== n.handshake.appKey) throw bad("invitation for another network");
	// an own device sends its root with all own invite.groups (EL23, PLANUNG IG1)
	const device = (inv.flags & INVITE_DEVICE) !== 0;
	if (device && (!n.invite || !n.inviteRoot)) throw bad("invitations are off (no invite in node.json)");
	const groups = device ? [...n.invite!.groups] : opts.backGroups !== undefined ? backGroupsArg(n, opts.backGroups) : undefined;
	const sas = inviteSas(inv.code, inv.peerId, n.identity.peerId);
	let conn: RpcConn;
	try {
		conn = await o.dial(inv.peerId, inv.addrs, signal);
	} catch {
		throw callError(CODE.unreachable, "inviting node unreachable");
	}
	const nowS = Math.floor(Date.now() / 1000);
	const back = groups && inv.flags & INVITE_MUTUAL ? await backToken(n, inv.peerId, groups, sas, nowS, device) : undefined;
	const backBundle = (r: InviteRecord): TokenBundle => {
		const t = r.redeemed.find((x) => equalBytes(x.peer, inv.peerId))!.tokens.at(-1)!;
		return { token: t.token, ...(t.seal ? { seal: t.seal, rootPqKey: n.inviteRoot!.mldsa!.publicKey } : {}) };
	};
	const args: Value[] = [inv.code];
	if (back) args.push([n.inviteRoot!.rootId, bundleValue(backBundle(back.r))]);
	let v: Value;
	try {
		try {
			v = await invoke(conn, METHOD.invite, args, signal);
		} catch (e) {
			// the connection was being closed ($goaway, e.g. a duplicate after SPEC 5.2): the
			// handler did not run (421); once more over the preferred one (PLANUNG ZBB5)
			if (!isCallError(e, CODE.goingAway)) throw e;
			conn = await o.dial(inv.peerId, inv.addrs, signal);
			v = await invoke(conn, METHOD.invite, args, signal);
		}
	} catch (e) {
		if (back?.fresh) {
			revokeRedemptions(n, back.r, () => true);
			storeInviteRecord(dirname(n.path), back.r, nowS);
		}
		throw e;
	}
	const answer = Array.isArray(v) && (v.length === 2 || v.length === 3) && v[0] instanceof Uint8Array ? v : undefined;
	const rootId = answer?.[0] as Uint8Array | undefined;
	const bundle = answer ? bundleFromValue(answer[1]!) : undefined;
	let rootOk = false;
	try {
		if (rootId) rootOk = equalBytes(parseRootIdText(rootIdText(rootId)), rootId);
	} catch {
		rootOk = false;
	}
	if (!rootId || !bundle || !rootOk) throw callError(CODE.internal, "invalid answer to $invite");
	const res = checkForeignToken(n.authorizer, rootId, n.identity.peerId, bundle);
	if (res !== "ok") throw callError(CODE.internal, `token of the invitation rejected: ${res}`);
	const devices = devicesArg(answer![2]);
	const ref = keepForeignToken(n, rootId, bundle, { peer: inv.peerId, at: Math.floor(Date.now() / 1000), devices });
	if (device) await addDevice(n, inv.peerId, rootId, bundle.rootPqKey);
	refreshKnownPeers(n);
	if (back) {
		// A may call at once: the counter-token counts as presented by A (EL15, IC4)
		const b = backBundle(back.r);
		if (addToken(n.authorizer, inv.peerId, b) === "ok" && n.rpc.access) storePut(n.rpc.access.store, b);
		admitIfTokens(conn);
	}
	return { conn, peer: inv.peerId, rootId, ref, bundle, sas, back: back !== undefined, device, devices };
}

// ---------------------------------------------------------------------------
// Renewing (EL17, step 4c.6)

/** Name and description of `node.invite.renew` (ID 66, PLANUNG EL17, IR1). */
export const INVITE_RENEW = "node.invite.renew";
export const INVITE_RENEW_DESCRIBE: { [key: string]: Value } = {
	desc: "renews the caller's token of an invitation in the last third of its validity (EL17)",
	args: { t: "tuple", elems: [{ t: "bytes", opt: true, desc: "token-ref" }] },
	result: { t: "tuple", elems: [{ t: "bytes", desc: "root-id" }, { t: "array", desc: "token-result" }, { t: "array", items: { t: "bytes" }, opt: true, desc: "devices" }] },
};

/** Is `until − now` at most a third of `validS` (EL17)? */
export const inviteRenewDue = (until: number, validS: number, nowS: number) => (until - nowS) * 3 <= validS;

/** Options of `node.invite.renew`; tests move the clock. */
export type InviteRenewOptions = { now?: () => number };

/**
 * `node.invite.renew [? token-ref]` (EL17, PLANUNG IR1–IR4): for every admitted peer without
 * a right, only on nodes with `invite`. The caller needs a redemption in a record that is
 * not over, with the given token (or, without `token-ref`, the due one that ends first),
 * and at most a third of `valid-s` left; otherwise `403` (`no redemption`, `not due`). The
 * new token has the same groups and checks and a new expiry; the redemption keeps it and
 * the one before (older ones are over), so a revocation hits both. Like `$invite`, the new
 * token counts as presented.
 */
export function inviteRenewMethod(n: NodeSetup, id: number, o: InviteRenewOptions = {}): ServiceMethod {
	const now = o.now ?? Date.now;
	const dir = dirname(n.path);
	return {
		name: INVITE_RENEW,
		id,
		describe: INVITE_RENEW_DESCRIBE,
		handler: async (c) => {
			const [ref] = c.args;
			if (c.args.length > 1 || (ref !== undefined && !(ref instanceof Uint8Array && ref.length === 16))) throw bad("[? token-ref]");
			const peer = c.peer;
			const root = n.inviteRoot;
			if (!peer || !root) throw callError(CODE.forbidden, "no redemption");
			const nowS = () => Math.floor(now() / 1000);
			const mine = (r: InviteRecord) =>
				r.redeemed.find((d) => equalBytes(d.peer, peer) && d.until > nowS() && d.tokens.length > 0 && (!ref || d.tokens.some((t) => equalBytes(tokenRef(t.token), ref))));
			// without token-ref: the due redemption that ends first, else any (then 403 not due)
			const found = loadInviteRecords(dir)
				.map((r) => ({ r, d: mine(r) }))
				.filter((x) => x.d)
				.sort((a, b) => Number(inviteRenewDue(b.d!.until, b.r.validS, nowS())) - Number(inviteRenewDue(a.d!.until, a.r.validS, nowS())) || a.d!.until - b.d!.until)[0];
			const devices = ownDevices(dir, peer);
			const answer = (bundle: TokenBundle): Value => {
				if (addToken(n.authorizer, peer, bundle) === "ok" && n.rpc.access) storePut(n.rpc.access.store, bundle);
				return devices.length ? [root.rootId, bundleValue(bundle), devices] : [root.rootId, bundleValue(bundle)];
			};
			if (!found) {
				// a token of another own device (EL24)
				if (ref instanceof Uint8Array) return answer(await renewForDevice(n, peer, ref, nowS()));
				throw callError(CODE.forbidden, "no redemption");
			}
			const rid = inviteRecordId(found.r);
			const bundle = await inviteLocked(n.inviteWaiting, rid, async () => {
				let r: InviteRecord;
				try {
					r = decodeInviteRecord(new Uint8Array(readFileSync(join(dir, INVITE_DIR, rid))));
				} catch {
					throw callError(CODE.forbidden, "no redemption");
				}
				const d = mine(r);
				if (!d) throw callError(CODE.forbidden, "no redemption");
				const t = nowS();
				if (!inviteRenewDue(d.until, r.validS, t)) throw callError(CODE.forbidden, "not due");
				const issued = await issueInviteToken(root, { holder: peer, groups: r.groups, ...(r.anywhere ? {} : { node: n.identity.peerId }), validS: r.validS }, t);
				const tok = { token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) };
				d.tokens = [d.tokens.at(-1)!, tok];
				d.until = t + r.validS;
				saveInviteRecord(dir, r);
				if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: `renew ${rid}` });
				return { token: tok.token, ...(tok.seal ? { seal: tok.seal, rootPqKey: root.mldsa!.publicKey } : {}) } as TokenBundle;
			});
			return answer(bundle);
		},
	};
}

/**
 * Renews own tokens of invitations at B (EL17, PLANUNG IR5, IR6): every token in `held/`
 * with `held/<ref>.from` (the inviting node and when the token came) whose remaining time
 * is at most a third of the time it had, if a connection to that node is open; at most once
 * per hour per token. The new token replaces the old one in `held/`. Returns how many were
 * renewed.
 */
export async function renewHeldInvites(n: NodeSetup, conns: Iterable<RpcConn>, attempts: Map<string, number>, nowMs = Date.now()): Promise<number> {
	const dir = heldDir(n.path);
	const nowS = Math.floor(nowMs / 1000);
	let renewed = 0;
	for (const b of [...n.held]) {
		const ref = tokenRef(b.token);
		const key = toHex(ref);
		const from = loadHeldFrom(dir, ref);
		const rootId = loadHeldRoot(dir, ref);
		if (!from || !rootId) continue;
		let expiry: number | undefined;
		try {
			expiry = tokenExpiry(await inspectToken(b.token, rootId))?.getTime();
		} catch {
			continue;
		}
		if (expiry === undefined) continue;
		const e = Math.floor(expiry / 1000);
		if (e <= nowS || !inviteRenewDue(e, e - from.at, nowS)) continue;
		if (nowMs - (attempts.get(key) ?? -Infinity) < INVITE_RENEW_RETRY_MS) continue;
		// first the inviting node, then its other own devices (EL24)
		const open = [...conns].filter((c) => !c.closed && c.peer);
		const candidates = fromGroup(from).flatMap((p) => open.filter((c) => equalBytes(c.peer!, p)));
		if (candidates.length === 0) continue;
		attempts.set(key, nowMs);
		for (const conn of candidates) {
			try {
				const v = await invoke(conn, METHOD_INVITE_RENEW, [ref], AbortSignal.timeout(10_000));
				const a = Array.isArray(v) && (v.length === 2 || v.length === 3) && v[0] instanceof Uint8Array ? v : undefined;
				const nb = a ? bundleFromValue(a[1]!) : undefined;
				if (!a || !nb) continue;
				// another device issues with its own root
				const newRoot = a[0] as Uint8Array;
				if (equalBytes(conn.peer!, from.peer) && !equalBytes(newRoot, rootId)) continue;
				if (checkForeignToken(n.authorizer, newRoot, n.identity.peerId, nb) !== "ok") continue;
				const devices = devicesArg(a[2]);
				keepForeignToken(n, newRoot, nb, { peer: conn.peer!.slice(), at: nowS, devices, ...(from.lost ? { lost: from.lost } : {}) });
				removeHeld(dir, ref);
				const i = n.held.findIndex((x) => equalBytes(tokenRef(x.token), ref));
				if (i >= 0) n.held.splice(i, 1);
				attempts.delete(key);
				refreshKnownPeers(n);
				renewed++;
				break;
			} catch {
				// refused or gone: the next one, otherwise again in an hour at the earliest
			}
		}
	}
	return renewed;
}

/** At most one attempt per token and hour (EL17). */
export const INVITE_RENEW_RETRY_MS = 3_600_000;
/** How often a running node looks for due tokens. */
export const INVITE_RENEW_CHECK_MS = 600_000;
/** ID of `node.invite.renew` (EL21). */
export const METHOD_INVITE_RENEW = 66;

// ---------------------------------------------------------------------------
// Own devices (EL23–EL25, step 4c.6b)

/** File of the own devices next to the records: `invites/devices` (PLANUNG IG3). */
export const INVITE_DEVICES_FILE = "devices";
/** Waiting messages to an own device (IG10): revoke a contact, report a lost device. */
export const DEVICE_OP_REVOKE = 0;
export const DEVICE_OP_LOST = 1;
/** IDs of the methods between own devices and to contacts (EL21). */
export const METHOD_DEVICES_REVOKE = 75;
export const METHOD_DEVICES_LOST = 76;
export const METHOD_INVITE_GONE = 77;

export type InviteDevice = { peer: PeerId; rootId: Uint8Array; lost: boolean; todo: Array<{ op: number; peer: PeerId }> };
/** Own devices and the reports to contacts still to deliver (`gone`). */
export type InviteDevices = { devices: InviteDevice[]; gone: Array<{ contact: PeerId; lost: PeerId }> };

/** `[[* [peer-id, root-id, lost, [* [op, peer-id]]]], [* [contact, lost]]]` (Anhang C). */
export function encodeInviteDevices(d: InviteDevices): Uint8Array {
	return encodeValue([d.devices.map((x) => [x.peer, x.rootId, x.lost, x.todo.map((t) => [t.op, t.peer])]), d.gone.map((g) => [g.contact, g.lost])]);
}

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
					if (op !== DEVICE_OP_REVOKE && op !== DEVICE_OP_LOST) throw fail();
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

/** Reads `invites/devices`; missing or broken = none. */
export function loadInviteDevices(dir: string): InviteDevices {
	try {
		return decodeInviteDevices(new Uint8Array(readFileSync(join(dir, INVITE_DIR, INVITE_DEVICES_FILE))));
	} catch {
		return { devices: [], gone: [] };
	}
}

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
		const d = loadInviteDevices(dir);
		const out = f(d);
		saveInviteDevices(dir, d);
		return out;
	});
}

/** The inviting node and its own devices from a `.from`, without the lost ones (IG9). */
function fromGroup(f: HeldFrom): PeerId[] {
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
async function addDevice(n: NodeSetup, peer: PeerId, rootId: Uint8Array, pqKey?: Uint8Array): Promise<void> {
	if (!addNodeRoot(n, rootId, pqKey, n.invite ? { prefixes: [], groups: [...n.invite.groups] } : undefined)) throw callError(CODE.internal, "device root does not match the profile");
	await devicesLocked(n, (d) => {
		const x = d.devices.find((e) => equalBytes(e.peer, peer));
		if (x) Object.assign(x, { rootId: rootId.slice(), lost: false });
		else d.devices.push({ peer: peer.slice(), rootId: rootId.slice(), lost: false, todo: [] });
	});
	refreshKnownPeers(n);
	if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: "device" });
}

/** `devices` of a result: list of peer IDs, otherwise none. */
function devicesArg(v: Value | undefined): PeerId[] {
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
 * record of its own (uses 0, the code never shown).
 */
async function renewForDevice(n: NodeSetup, peer: PeerId, ref: Uint8Array, nowS: number): Promise<TokenBundle> {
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
		flags: 0,
		anywhere: true,
		created: nowS,
		label: null,
		net: null,
		redeemed: [{ peer: peer.slice(), time: nowS, sas: 0, until: nowS + validS, tokens: [tok] }],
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
 * `node.devices.lost` (waiting until reachable); (3) the own tokens for it are revoked;
 * (4) every contact gets `node.invite.gone`. Returns the number of revocation entries.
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
	await devicesLocked(n, (d) => {
		for (const c of contactsOf(dir, d, n.identity.peerId)) {
			if (!d.gone.some((g) => equalBytes(g.contact, c) && equalBytes(g.lost, peer))) d.gone.push({ contact: c, lost: peer.slice() });
		}
	});
	refreshKnownPeers(n);
	if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail: "lost" });
	return revoked;
}

/** A contact's own tokens are revoked on one device: the others get it too (EL24, IG6). */
async function tellRevoked(n: NodeSetup, peers: PeerId[]): Promise<void> {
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
					describe: { desc: "an own device revokes a contact here too (EL24)", args: { t: "tuple", elems: [{ t: "bytes", desc: "peer-id" }] }, result: { t: "uint", desc: "revocation entries" } },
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
					describe: { desc: "an own device reports another own device lost (EL25)", args: { t: "tuple", elems: [{ t: "bytes", desc: "peer-id" }] }, result: { t: "null" } },
					handler: async (c) => {
						ownDeviceCaller(n, c.peer);
						const peer = one(c.args);
						if (equalBytes(peer, n.identity.peerId)) throw bad("cannot report this node lost");
						const x = loadInviteDevices(dir).devices.find((e) => equalBytes(e.peer, peer));
						if (!x) throw callError(CODE.notFound, "unknown device");
						if (equalBytes(peer, c.peer!)) throw bad("cannot report the caller lost");
						await loseDevice(n, peer, false);
						return null;
					},
				},
			];
	return [
		...devices,
		{
			name: "node.invite.gone",
			id: ids.inviteGone,
			describe: { desc: "a device of the inviting node reports another of them lost (EL25)", args: { t: "tuple", elems: [{ t: "bytes", desc: "peer-id" }] }, result: { t: "null" } },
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
function adminDeviceMethods(n: NodeSetup, s: AdminState, ids: typeof ADMIN_INVITE_IDS): ServiceMethod[] {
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
				await syncInvites(n, s.conns.keys());
				return { revoked, waiting: waitingCount(loadInviteDevices(dir)) };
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
