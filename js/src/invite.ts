/**
 * Invite (PLANUNG 68, EL5–EL8, EL14): `"ali1" ‖ base32(CBOR [[peer-id, [* multiaddr]], code,
 * expires, flags, ? net])` for QR codes and links. A ticket without static-ek plus a one-time
 * code, an expiry and flags. Same behaviour as go/invite.go and rust/src/invite.rs
 * (vectors/invite.json).
 */
import { blake2s } from "@noble/hashes/blake2.js";
import { MAX_RECORD_ADDRS, MAX_RECORD_LEN } from "./addrrecord.ts";
import { base32Decode, base32Encode, equalBytes, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, isUint, type Value } from "./cbor.ts";
import { alligatorError, isAlligatorError } from "./errors.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { checkPeerAddr } from "./multiaddr.ts";

/** Precedes every invite (case-insensitive when reading); it tells every reader that a secret is inside. */
export const INVITE_PREFIX = "ali1";
/** Link form of the command and the app (EL8). */
export const INVITE_LINK_PREFIX = "alligator://invite/";
/** Longest invite tools and libraries may create (EL7). */
export const MAX_INVITE_CHARS = 300;
/** Length of the one-time code in bytes (EL5). */
export const INVITE_CODE_LEN = 16;
/** Flag bits (EL6); unknown bits are kept but ignored. */
export const INVITE_CONFIRM = 1;
/** Flag bit `mutual`: the redeeming node may send a counter-token back (`back`, SPEC 2). */
export const INVITE_MUTUAL = 2;
/** Flag bit `device`: the redeeming node becomes an own device of the inviting node; implies `mutual`. */
export const INVITE_DEVICE = 4;
const MAX_INVITE_NET = 256;
/** Groups of one invitation, its redemptions and the bytes of its local note (EL5, EL19). */
export const MAX_INVITE_GROUPS = 4;
/** Most redemptions of one invitation. */
export const MAX_INVITE_USES = 100;
/** Longest local note of an invitation, in bytes UTF-8. */
export const MAX_INVITE_LABEL = 64;
/** Default, minimum and maximum time until an invitation expires, in seconds (EL5). */
export const INVITE_EXPIRES_S = { default: 86_400, min: 60, max: 30 * 86_400 };
/** Default, minimum and maximum validity of the tokens of a redemption, in seconds (EL5). */
export const INVITE_VALID_S = { default: 90 * 86_400, min: 3_600, max: 90 * 86_400 };
const encoder = new TextEncoder();

/**
 * Content of an invite: the inviting node's peer ID and addresses, the one-time code, the
 * expiry, the flag bits and optionally the appKey (`net`).
 */
export type Invite = {
	peerId: PeerId;
	addrs: Uint8Array[];
	/** INVITE_CODE_LEN bytes. */
	code: Uint8Array;
	/** Unix time in seconds. */
	expires: number;
	flags: number;
	/** The appKey, if it is part of the invite. */
	net?: string;
};

const bad = () => alligatorError("invite", "invalid invite");
const tooLong = () => alligatorError("inviteTooLong", `invite longer than ${MAX_INVITE_CHARS} characters`);

/** Text form of an invite; the rules are the same as for reading, and the text has at most MAX_INVITE_CHARS characters (EL7). */
export function inviteText(inv: Invite): string {
	const v: Value[] = [[inv.peerId, inv.addrs], inv.code, inv.expires, inv.flags];
	if (inv.net !== undefined) v.push(inv.net);
	let raw: Uint8Array;
	try {
		raw = encodeValue(v);
	} catch {
		throw bad();
	}
	const s = INVITE_PREFIX + base32Encode(raw);
	parseInvite(s);
	if (s.length > MAX_INVITE_CHARS) throw tooLong();
	return s;
}

/**
 * Takes the candidate addresses in their order as long as the invite stays within
 * MAX_INVITE_CHARS; returns the text and the addresses taken (EL7). An invite that is too
 * long even without addresses (for example because of net) is an error, never cut silently.
 */
export function fitInvite(inv: Invite, candidates: Uint8Array[]): { text: string; addrs: Uint8Array[] } {
	let cur: Invite = { ...inv, addrs: [] };
	let text = inviteText(cur);
	for (const a of candidates) {
		if (cur.addrs.length === MAX_RECORD_ADDRS) break;
		const next = { ...cur, addrs: [...cur.addrs, a] };
		try {
			text = inviteText(next);
			cur = next;
		} catch (e) {
			if (!isAlligatorError(e, "inviteTooLong")) throw e;
		}
	}
	return { text, addrs: cur.addrs };
}

/** The candidate addresses that are not in the invite `text`, in their order (PLANUNG RF19). */
export function omittedAddrs(text: string, candidates: Uint8Array[]): Uint8Array[] {
	const { addrs } = parseInvite(text);
	return candidates.filter((c) => !addrs.some((a) => equalBytes(a, c)));
}

/** Link form of an invite for the command and the app (EL8). */
export function inviteLink(text: string): string {
	return INVITE_LINK_PREFIX + text;
}

/**
 * Takes the invite out of a link (EL8): after the '#' if there is one, which http and https
 * links MUST have (the secret never goes to a web server), otherwise after the last '/'.
 * A bare text stays as it is.
 */
function inviteFromLink(s: string): string | undefined {
	const i = s.indexOf("://");
	if (i < 0) return s;
	const h = s.indexOf("#");
	if (h >= 0) return s.slice(h + 1);
	const scheme = s.slice(0, i).toLowerCase();
	if (scheme === "http" || scheme === "https") return undefined;
	return s.slice(s.lastIndexOf("/") + 1);
}

/**
 * Reads an invite strictly, also from a link (EL6, EL8): prefix, base32 without padding and
 * with zero fill bits, deterministic CBOR, a ticket of exactly peer ID and at most 16 valid
 * multiaddrs (no static-ek), a code of 16 bytes, expires and flags up to 2^53 − 1, net 1 to
 * 256 bytes, at most 1024 bytes of CBOR. The expiry is not checked here.
 */
export function parseInvite(s: string): Invite {
	const l = inviteFromLink(s.trim())?.toLowerCase();
	const raw = l?.startsWith(INVITE_PREFIX) ? base32Decode(l.slice(INVITE_PREFIX.length)) : undefined;
	if (!raw || raw.length === 0 || raw.length > MAX_RECORD_LEN) throw bad();
	let v: Value;
	try {
		v = decodeValue(raw);
	} catch {
		throw bad();
	}
	if (!Array.isArray(v) || (v.length !== 4 && v.length !== 5) || !equalBytes(encodeValue(v), raw)) throw bad();
	const [tk, code, expires, flags, net] = v;
	if (!Array.isArray(tk) || tk.length !== 2 || !(code instanceof Uint8Array) || code.length !== INVITE_CODE_LEN || !isUint(expires) || !isUint(flags)) throw bad();
	const [pid, list] = tk;
	if (!(pid instanceof Uint8Array) || !Array.isArray(list) || list.length > MAX_RECORD_ADDRS) throw bad();
	let peerId: PeerId;
	try {
		peerId = parsePeerId(pid);
	} catch {
		throw bad();
	}
	const addrs: Uint8Array[] = [];
	for (const a of list) {
		if (!(a instanceof Uint8Array)) throw bad();
		try {
			checkPeerAddr(a);
		} catch {
			throw bad();
		}
		addrs.push(a);
	}
	const inv: Invite = { peerId, addrs, code, expires, flags };
	if (v.length === 5) {
		if (typeof net !== "string") throw bad();
		const n = encoder.encode(net).length;
		if (n === 0 || n > MAX_INVITE_NET) throw bad();
		inv.net = net;
	}
	return inv;
}

/** The only form of the code the inviting node keeps (EL5): BLAKE2s-256(key = code, "alligator/2 invite"). */
export function inviteCodeHash(code: Uint8Array): Uint8Array {
	return blake2s(encoder.encode("alligator/2 invite"), { key: code });
}

/** Names an invite in lists and the audit log: the first 8 bytes of the code hash as 16 hex characters (EL5). */
export function inviteId(code: Uint8Array): string {
	return toHex(inviteCodeHash(code).subarray(0, 8));
}

/**
 * Comparison number both sides show (EL14): uint32be(BLAKE2s-256(key = code,
 * "alligator/2 invite sas" ‖ peer-id-A ‖ peer-id-B)[0..4]) mod 1 000 000, A the inviting
 * and B the redeeming node.
 */
export function inviteSas(code: Uint8Array, a: PeerId, b: PeerId): number {
	const label = encoder.encode("alligator/2 invite sas");
	const msg = new Uint8Array(label.length + a.length + b.length);
	msg.set(label);
	msg.set(a, label.length);
	msg.set(b, label.length + a.length);
	const h = blake2s(msg, { key: code });
	return new DataView(h.buffer, h.byteOffset, 4).getUint32(0) % 1_000_000;
}

/** Shows the comparison number as six digits in two groups ("012 345"). */
export function inviteSasText(n: number): string {
	const p = (x: number) => String(x).padStart(3, "0");
	return `${p(Math.floor(n / 1000))} ${p(n % 1000)}`;
}
