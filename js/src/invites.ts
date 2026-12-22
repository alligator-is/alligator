/**
 * Invitations at the inviting node A (PLANUNG 68, step 4c.3): the invitation root in
 * invites/root.seed (EL2), records in invites/<id> (EL5), tokens of the invitation root
 * (EL13) and admin.invites.ls/create/remove/root (EL21). Same formats as go/invites.go and
 * rust/src/invites.rs (vectors/invite.json).
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleFromValue, bundleValue } from "./access.ts";
import { type AdminState, ADMIN_DESCRIBE } from "./admin.ts";
import { audit } from "./audit.ts";
import { checkForeignToken, revoke, tokenRef, type TokenBundle } from "./authorizer.ts";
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
import { METHOD } from "./manifest.ts";
import { keepForeignToken, type NodeSetup } from "./node.ts";
import { addRevocation, revocationsSince } from "./revocations.ts";
import { createRoot, type IssuedToken, issueTokenCode, NAME_PATTERN, parseRootIdText, type Root, rootIdText, signRevocation } from "./roots.ts";
import { callError, type InviteHook, invoke, type RpcConn, type ServiceMethod } from "./rpc.ts";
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
export const ADMIN_INVITE_IDS = { ls: 67, create: 68, remove: 69, revoke: 70, accept: 73, root: 74 };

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
 * admin.invites.ls, .create, .remove, .revoke, .accept and .root of a node from node.json.
 * `dial` is the node's own dialing (D4) for .accept; without it .accept gives 503.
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
		method("admin.invites.revoke", ids.revoke, [1, 2], "[id, ? peer-id]", (a) => {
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
			const count = revokeRedemptions(n, r, (x) => !peer || equalBytes(x.peer, peer));
			storeInviteRecord(dir, r, nowS());
			return count;
		}),
		method("admin.invites.accept", ids.accept, [1, 2], "[invite-text, ? back-groups]", async (a) => {
			const [text, back] = a;
			if (typeof text !== "string") throw bad("invite-text must be tstr");
			// back-groups is for the counter-invitation (EL15, step 4c.5): checked, not used yet
			if (back !== undefined && (!Array.isArray(back) || !back.every(isName))) throw bad("back-groups must be a list of group names");
			if (!dial) throw callError(CODE.unreachable, "node cannot dial");
			const r = await acceptInviteWith({ dial, setup: n }, text);
			return { peer: r.peer, root: r.rootId, ref: r.ref };
		}),
		method("admin.invites.root", ids.root, 0, "[]", () => {
			const r = n.inviteRoot;
			if (!r) throw bad("invitations are off (no invite in node.json)");
			return r.mldsa ? [r.rootId, r.mldsa.publicKey] : [r.rootId];
		}),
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

/**
 * Checks the arguments of `$invite` (EL10, EL11): `[code: bstr .size 16, ? back: token-result]`.
 * The same messages in TS, Go and Rust (11.1).
 */
export function inviteArgs(args: Value[]): { code: Uint8Array; back?: TokenBundle } {
	if (args.length < 1 || args.length > 2) throw bad("[code, ? back]");
	if (encodeValue(args).length > (args.length > 1 ? INVITE_LIMITS.argsBack : INVITE_LIMITS.args)) throw bad("arguments too large");
	const code = args[0];
	if (!(code instanceof Uint8Array) || code.length !== INVITE_CODE_LEN) throw bad(`code must be ${INVITE_CODE_LEN} bytes`);
	if (args.length === 1) return { code };
	const back = bundleFromValue(args[1]!);
	if (!back) throw bad("back must be a token-result");
	return { code, back };
}

/**
 * The handler of `$invite` for a node with `invite` (EL9–EL11, EL13, EL19): order arguments,
 * brake, code hash, expiry, uses, confirmation, issue. The same peer gets its token again
 * without a new use while the record exists. Redemptions of one invitation run one after
 * the other, so of two with `uses: 1` exactly one wins.
 */
export function createInviteHook(n: NodeSetup, now: () => number = Date.now): InviteHook {
	const dir = dirname(n.path);
	const brake: Brake = { fails: new Map(), running: 0, minute: { start: 0, n: 0 } };
	const locks = new Map<string, Promise<unknown>>();
	const log = (peer: PeerId, detail: string) => {
		if (n.rpc.audit) audit(n.rpc.audit, "invite", { peer, detail });
	};
	const tooMany = (peer: PeerId) => {
		log(peer, "rate");
		return callError(CODE.tooMany, INVITE_TOO_MANY);
	};
	return async ({ peer, from, args }) => {
		const { code } = inviteArgs(args);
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
		brake.running++;
		const before = locks.get(id) ?? Promise.resolve();
		const run = before.then(async () => {
			const path = join(dir, INVITE_DIR, id);
			let r: InviteRecord;
			try {
				r = decodeInviteRecord(new Uint8Array(readFileSync(path)));
			} catch {
				throw refuse("unknown");
			}
			if (!timingSafeEqual(r.codeHash, hash)) throw refuse("unknown");
			const nowS = Math.floor(now() / 1000);
			const root = n.inviteRoot!;
			const result = (tok: { token: Uint8Array; seal?: Uint8Array }) => {
				const bundle: TokenBundle = { token: tok.token, ...(tok.seal ? { seal: tok.seal, rootPqKey: root.mldsa!.publicKey } : {}) };
				return { value: [root.rootId, bundleValue(bundle)], bundle };
			};
			const again = r.redeemed.find((x) => equalBytes(x.peer, peer) && x.until > nowS && x.tokens.length > 0);
			if (again) {
				log(peer, `ok ${id}`);
				return result(again.tokens.at(-1)!);
			}
			if (r.expires <= nowS) throw refuse(`expired ${id}`);
			if (r.uses <= 0) throw refuse(`used ${id}`);
			// confirmation by a human comes with step 4c.5; until then nobody confirms
			if (r.flags & INVITE_CONFIRM) throw refuse(`declined ${id}`);
			const issued = await issueInviteToken(root, { holder: peer, groups: r.groups, ...(r.anywhere ? {} : { node: n.identity.peerId }), validS: r.validS }, nowS);
			const tok = { token: issued.token, ...(issued.seal ? { seal: issued.seal } : {}) };
			r.uses--;
			r.redeemed.push({ peer: peer.slice(), time: nowS, sas: inviteSas(code, n.identity.peerId, peer), until: nowS + r.validS, tokens: [tok] });
			saveInviteRecord(dir, r);
			log(peer, `ok ${id}`);
			return result(tok);
		});
		const settled = run.catch(() => {});
		locks.set(id, settled);
		try {
			return await run;
		} finally {
			brake.running--;
			if (locks.get(id) === settled) locks.delete(id);
		}
	};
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

/** What acceptInvite gives back; `conn` is the connection to A, B is admitted there. */
export type InviteAccepted = { conn: RpcConn; peer: PeerId; rootId: Uint8Array; ref: Uint8Array; bundle: TokenBundle };

/** What accepting needs of the running node. */
export type InviteAcceptor = {
	dial: (peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal) => Promise<RpcConn>;
	setup: NodeSetup;
};

/**
 * Accepts an invitation (EL9, EL16): dials A with the own identity and tokens (D4), calls
 * `$invite` with the code, checks the token (precheck, signature with the key from the
 * root ID, seal in profile pq, holder = own peer ID) and keeps it in `held/` with
 * `held/<token-ref>.root`. Errors of A come back unchanged (`403 invite`, `429`, `404`).
 */
export async function acceptInviteWith(o: InviteAcceptor, text: string, signal?: AbortSignal): Promise<InviteAccepted> {
	let inv: Invite;
	try {
		inv = parseInvite(text);
	} catch (e) {
		throw bad(e instanceof Error ? e.message : "invalid invite");
	}
	const n = o.setup;
	if (inv.net !== undefined && inv.net !== n.handshake.appKey) throw bad("invitation for another network");
	let conn: RpcConn;
	try {
		conn = await o.dial(inv.peerId, inv.addrs, signal);
	} catch {
		throw callError(CODE.unreachable, "inviting node unreachable");
	}
	const v = await invoke(conn, METHOD.invite, [inv.code], signal);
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
	const ref = keepForeignToken(n, rootId, bundle);
	return { conn, peer: inv.peerId, rootId, ref, bundle };
}
