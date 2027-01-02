/**
 * The own tokens of a running node (SPEC 11.4, PLANUNG SA2): it reads `held/` again when another
 * program has put a token there or taken one away, and says in time which token ends. Same behaviour
 * as go/held_watch.go and rust/src/held_watch.rs.
 */
import { readdirSync } from "node:fs";
import type { TokenBundle } from "./authorizer.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { type PeerId, peerIdText } from "./identity.ts";
import { heldFor, inviterOf, refreshKnownPeers } from "./invite-devices.ts";
import { HELD_NAME, heldDir, isHolder, loadHeldFrom, loadHeldRoot, type NodeSetup, readHeld } from "./node.ts";
import { inspectToken, tokenExpiry } from "./roots.ts";
import { presentTokens, type RpcConn, showsTokens } from "./rpc.ts";
import { tokenRef } from "./token.ts";

/** An own token that ends within this time (s) is reported. */
export const TOKEN_ENDS_SOON_S = 14 * 86_400;

/** An own token that ends soon or has ended: `until` in seconds since 1970, `peer` if it is only for that one. */
export type TokenEnd = { ref: Uint8Array; until: number; peer?: PeerId };

/** A line for the log: which token, and until when it holds. */
export function tokenEndText(t: TokenEnd): string {
	return `a token of this node${t.peer ? ` for ${peerIdText(t.peer)}` : ""} is valid until ${new Date(t.until * 1000).toISOString().slice(0, 19)}Z`;
}

/** The own tokens of a running node and when they end. */
export type HeldWatch = {
	setup: NodeSetup;
	conns: () => Iterable<RpcConn>;
	/** Clock in ms. */
	now: () => number;
	/** Is called once when a token ends soon, and once when it has ended. */
	onTokenEnds?: ((t: TokenEnd) => void) | undefined;
	/** By token-ref (hex): when the token ends (s), undefined without an end; and what was reported. */
	ends: Map<string, { until: number | undefined; told?: "soon" | "over" }>;
};

/** The watch of a node; it looks with every call of {@link heldWatchTick}. */
export const createHeldWatch = (o: Omit<HeldWatch, "ends">): HeldWatch => ({ ...o, ends: new Map() });

/** Looks now: takes over what has changed in `held/`, then reports the tokens that end. */
export async function heldWatchTick(w: HeldWatch): Promise<void> {
	rereadHeld(w.setup, w.conns());
	const held = w.setup.held.map((b) => ({ b, key: toHex(tokenRef(b.token)) }));
	for (const { b, key } of held) if (!w.ends.has(key)) w.ends.set(key, { until: await heldUntil(w.setup, b) });
	for (const key of w.ends.keys()) if (!held.some((h) => h.key === key)) w.ends.delete(key);
	for (const t of endingTokens(w)) {
		const e = w.ends.get(toHex(t.ref))!;
		const state = t.until * 1000 <= w.now() ? "over" : "soon";
		if (e.told === state) continue;
		e.told = state;
		w.onTokenEnds?.(t);
	}
}

/** The own tokens that end soon or have ended, the earliest first (`admin.status`). */
export function endingTokens(w: HeldWatch): TokenEnd[] {
	const out: TokenEnd[] = [];
	for (const b of w.setup.held) {
		const ref = tokenRef(b.token);
		const until = w.ends.get(toHex(ref))?.until;
		if (until === undefined || until > w.now() / 1000 + TOKEN_ENDS_SOON_S) continue;
		const from = loadHeldFrom(heldDir(w.setup.path), ref);
		out.push({ ref, until, ...(from ? { peer: inviterOf(from) } : {}) });
	}
	return out.sort((a, b) => a.until - b.until);
}

/**
 * Takes over what another program has changed in `held/`: a new token is presented on the open
 * connections, one whose file is gone is not shown any more. True if something was different.
 */
export function rereadHeld(n: NodeSetup, conns: Iterable<RpcConn>): boolean {
	const dir = heldDir(n.path);
	let names: string[];
	try {
		names = readdirSync(dir).filter((f) => HELD_NAME.test(f));
	} catch {
		return false; // not to be read at this moment: next time
	}
	const refs = n.held.map((b) => toHex(tokenRef(b.token)));
	const added = names
		.filter((f) => !refs.includes(f))
		.flatMap((f) => readHeld(dir, f) ?? [])
		.filter((b) => isHolder(b, n.identity.peerId));
	const gone = refs.filter((r) => !names.includes(r));
	if (added.length === 0 && gone.length === 0) return false;
	for (const r of gone) n.held.splice(n.held.findIndex((b) => toHex(tokenRef(b.token)) === r), 1);
	n.held.push(...added);
	refreshKnownPeers(n);
	const open = [...conns];
	for (const b of added) presentHeld(n, open, b);
	return true;
}

/**
 * Presents a new own token at once on the open connections, not only on the next one (PLANUNG 4e.6):
 * only where it is among the tokens for that peer (8.7, PLANUNG EL26), and not to strangers (GZ14).
 */
export function presentHeld(n: NodeSetup, conns: Iterable<RpcConn>, b: TokenBundle): void {
	const ref = tokenRef(b.token);
	const chosen = (p: PeerId) => heldFor(n, p).some((x) => equalBytes(tokenRef(x.token), ref));
	for (const conn of conns) if (!conn.closed && conn.peer && chosen(conn.peer) && showsTokens(conn)) void presentTokens(conn, [b]).catch(() => {});
}

/**
 * Presents on a connection that has just joined the open ones the own tokens for its peer that came while it
 * was being made (PLANUNG CI45): its HELLO does not name them, and `presentHeld` did not see it yet. Mostly
 * there are none, and nothing goes out.
 */
export function presentLate(n: NodeSetup, conn: RpcConn): void {
	// what the HELLO named, not `conn.own`: that is chosen only after the handshake
	const named = new Set([...(conn.sc.told ?? []).map(toHex), ...conn.shown]);
	const unnamed = (b: TokenBundle) => !named.has(toHex(tokenRef(b.token)));
	if (!conn.peer || !n.held.some(unnamed)) return;
	const late = heldFor(n, conn.peer).filter(unnamed);
	if (late.length > 0 && showsTokens(conn)) void presentTokens(conn, late).catch(() => {});
}

/** When an own token ends (s); undefined without an end or if no known root has signed it. */
async function heldUntil(n: NodeSetup, b: TokenBundle): Promise<number | undefined> {
	const own = loadHeldRoot(heldDir(n.path), tokenRef(b.token));
	for (const root of own ? [own] : n.roots) {
		try {
			const at = tokenExpiry(await inspectToken(b.token, root));
			return at && Math.floor(at.getTime() / 1000);
		} catch {
			// of another root
		}
	}
	return undefined;
}

/**
 * Why a peer may have refused a call or ended the connection without an answer, as far as this node can
 * tell (PLANUNG SA3): it has no token for the peer, or none that still holds. Undefined if that is not
 * the reason.
 */
export async function missingToken(n: NodeSetup, peer: PeerId, nowMs: number): Promise<string | undefined> {
	const mine = heldFor(n, peer);
	if (mine.length === 0) return "this node has no token for this peer";
	for (const b of mine) {
		const until = await heldUntil(n, b);
		if (until === undefined || until * 1000 > nowMs) return undefined;
	}
	return "the token of this node for this peer has ended";
}
