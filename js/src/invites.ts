/**
 * Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
 * invites/root.seed (EL2), records in invites/<id> (EL5), tokens of the invitation root
 * (EL13) and admin.invites.ls/create/remove/root (EL21). Same formats as go/invites.go and
 * rust/src/invites.rs (vectors/invite.json).
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AdminState, ADMIN_DESCRIBE } from "./admin.ts";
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
	inviteSasText,
	type Invite,
	MAX_INVITE_CHARS,
	MAX_INVITE_GROUPS,
	MAX_INVITE_LABEL,
	MAX_INVITE_USES,
} from "./invite.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import type { NodeSetup } from "./node.ts";
import { createRoot, type IssuedToken, issueTokenCode, NAME_PATTERN, type Root } from "./roots.ts";
import { callError, type ServiceMethod } from "./rpc.ts";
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
		anywhere: Boolean(c.anywhere),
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
export const ADMIN_INVITE_IDS = { ls: 67, create: 68, remove: 69, root: 74 };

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

/** admin.invites.ls, .create, .remove and .root of a node from node.json. */
export function adminInviteMethods(n: NodeSetup, s: AdminState, ids = ADMIN_INVITE_IDS): ServiceMethod[] {
	const dir = dirname(n.path);
	const nowS = () => Math.floor(Date.now() / 1000);
	const method = (name: string, id: number, argc: number, usage: string, f: (args: Value[]) => Value): ServiceMethod => ({
		name,
		id,
		describe: ADMIN_DESCRIBE[name]!,
		handler: (c) => {
			if (c.args.length !== argc) throw bad(usage);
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
			const id = a[0];
			if (typeof id !== "string" || !INVITE_ID.test(id)) throw bad("id must be 16 lowercase hex characters");
			const path = join(dir, INVITE_DIR, id);
			let b: Uint8Array;
			try {
				b = new Uint8Array(readFileSync(path));
			} catch {
				throw callError(CODE.notFound, "unknown invitation");
			}
			try {
				const r = decodeInviteRecord(b);
				const now = nowS();
				if (r.redeemed.some((x) => x.until > now)) throw bad("redeemed: revoke it instead");
			} catch (e) {
				if (!(e instanceof Error) || e.message !== "invalid invite record") throw e;
			}
			rmSync(path, { force: true });
			return null;
		}),
		method("admin.invites.root", ids.root, 0, "[]", () => {
			const r = n.inviteRoot;
			if (!r) throw bad("invitations are off (no invite in node.json)");
			return r.mldsa ? [r.rootId, r.mldsa.publicKey] : [r.rootId];
		}),
	];
}
