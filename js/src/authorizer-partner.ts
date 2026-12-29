/**
 * Partners in the authorizer (SPEC 8.13, PLANUNG DK20 to DK25): mandates that came along with
 * tokens, which rules hold for the tokens of a root, and whose revocation counts for what.
 */
import type { Authorizer, TrustedRoot } from "./authorizer.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { type Mandate, mandateHolds, partnerRevocationId, readMandate, verifyMandate } from "./mandate.ts";
import { rootIdEd25519, rootIdProfile, rootPqKeyMatches } from "./roots.ts";
import { type BundleMandate, MAX_BUNDLE_MANDATES, tokenRef, type TokenBundle } from "./token.ts";

/** A node keeps at most this many mandates, and this many of one partner. */
export const MAX_MANDATES = 64;
export const MAX_PARTNER_MANDATES = 4;

/**
 * A mandate the node has taken on: `root` is the partner, as a root with this scope (8.12). `id` and `partnerId`
 * (hex) are what the issuer may revoke: this mandate, or everything it has given the partner. `bytes`: as it was checked.
 */
export type HeldMandate = { mandate: Mandate; bytes: Uint8Array; id: string; partnerId: string; root: TrustedRoot };

/** A root from `roots`, or the own one. */
export function trustedRoot(az: Authorizer, id: Uint8Array): TrustedRoot | undefined {
	return az.roots.find((x) => equalBytes(x.id, id));
}

/**
 * Is this ID (hex) revoked for what `owner` has signed? The revocations of a root count for what it has
 * signed itself, those of a root without a scope for everything (8.8, PLANUNG DK23).
 */
export function isRevoked(az: Authorizer, id: string, owner: Uint8Array): boolean {
	const by = az.revoked.get(id);
	if (!by) return false;
	return by.has(EVERYBODY) || by.has(toHex(owner)) || az.roots.some((r) => !r.scope && by.has(toHex(r.id)));
}

/** In `Authorizer.revoked` instead of a root: the application itself has revoked it. */
export const EVERYBODY = "";

/** Does a mandate count now? Asked anew for every decision (PLANUNG DK22). */
export function mandateCounts(az: Authorizer, h: HeldMandate, nowMs: number): boolean {
	const issuer = trustedRoot(az, h.mandate.issuer);
	return issuer !== undefined && !issuer.scope && mandateHolds(h.mandate, Math.floor(nowMs / 1000)) && ![h.id, h.partnerId].some((id) => isRevoked(az, id, issuer.id));
}

/**
 * What holds for the tokens of a root now: its entry in `roots`, otherwise one entry for each mandate that
 * counts. A token may do what one of them allows; they are never mixed (8.13).
 */
export function entriesFor(az: Authorizer, root: Uint8Array, nowMs: number): TrustedRoot[] {
	const own = trustedRoot(az, root);
	return own ? [own] : az.mandates.filter((h) => equalBytes(h.root.id, root) && mandateCounts(az, h, nowMs)).map((h) => h.root);
}

/** Does a token count under this entry? One that is bound to mandates only under those of the issuers it names (PLANUNG DK33). */
export function countsUnder(t: { mandateFrom?: Uint8Array[] }, r: TrustedRoot): boolean {
	return !t.mandateFrom || (r.issuer !== undefined && t.mandateFrom.some((id) => equalBytes(id, r.issuer!)));
}

/** This much longer than `maxDays` a token may hold: the clocks of the issuer and the node differ (8.12). */
export const MAX_DAYS_GRACE_S = 5 * 60;

/**
 * The entries that hold for this token: with `maxDays` it has to end within these days, by what its root has
 * signed ({@link authorityEnd}). A block the holder has added does not count: with it a token for a year would
 * be one for a few days that begins anew each day (8.12, PLANUNG MD1). The node looks at this end itself: a token
 * may name a time of its own, and with that its check always holds (PLANUNG DK35). One that is bound to a mandate
 * has only the entries of its issuers (PLANUNG DK33). None: the token counts for nothing.
 */
export function rulesFor(az: Authorizer, t: { root: Uint8Array; rootEnd?: number; mandateFrom?: Uint8Array[] }, nowMs: number): TrustedRoot[] {
	const now = Math.floor(nowMs / 1000);
	const inTime = (days: number) => t.rootEnd !== undefined && now < t.rootEnd && t.rootEnd <= now + days * 86_400 + MAX_DAYS_GRACE_S;
	return entriesFor(az, t.root, nowMs).filter((r) => (r.scope?.maxDays === undefined || inTime(r.scope.maxDays)) && countsUnder(t, r));
}

/** The fact `mandate(hex:…)`: under whose mandate a token is asked; nothing for a token of a root in `roots` (8.13). */
export const mandateFact = (r: TrustedRoot): string => (r.issuer ? `mandate(hex:${toHex(r.issuer)});\n` : "");

/** The partner that signed a token, the opened token, and the mandates that came along and are new here. */
export type FoundPartner = { root: TrustedRoot; biscuit: unknown; fresh: HeldMandate[] };

/**
 * Looks for the partner that signed a token, if no root in `roots` did: among the mandates the node knows and
 * those in the bundle. The signature of a new mandate is checked last. Takes nothing on; {@link takeMandates} does.
 */
export function findPartner(az: Authorizer, t: TokenBundle, open: (key: unknown) => unknown, nowMs: number): FoundPartner | undefined {
	const known = az.mandates.filter((h) => mandateCounts(az, h, nowMs));
	let found: FoundPartner | undefined;
	for (const [i, h] of known.entries()) {
		if (known.findIndex((x) => equalBytes(x.root.id, h.root.id)) < i) continue; // each partner once
		const biscuit = open(h.root.key);
		if (biscuit === undefined) continue;
		found = { root: h.root, biscuit, fresh: [] };
		break;
	}
	for (const m of (t.mandates ?? []).slice(0, MAX_BUNDLE_MANDATES)) {
		const h = readHeld(az, m.mandate);
		if (!h || !mandateCounts(az, h, nowMs)) continue;
		if (found && !equalBytes(found.root.id, h.root.id)) continue;
		const all = [...known, ...(found?.fresh ?? [])];
		const same = all.filter((x) => equalBytes(x.root.id, h.root.id));
		if (same.some((x) => x.id === h.id)) continue;
		// with four the one that ends first makes room, so that it does not matter which comes first
		if (same.length < MAX_PARTNER_MANDATES ? all.length >= MAX_MANDATES : same.filter((x) => x.mandate.until >= h.mandate.until).length >= MAX_PARTNER_MANDATES) continue;
		const biscuit = found?.biscuit ?? open(h.root.key);
		if (biscuit === undefined || !signedByIssuer(az, m, h.mandate.issuer)) continue;
		found ??= { root: h.root, biscuit, fresh: [] };
		found.fresh.push(h);
	}
	return found;
}

function readHeld(az: Authorizer, bytes: Uint8Array): HeldMandate | undefined {
	const r = readMandate(bytes);
	if (!r) return undefined;
	const { issuer, partner, scope } = r.mandate;
	try {
		return { mandate: r.mandate, bytes: bytes.slice(), id: toHex(r.id), partnerId: toHex(partnerRevocationId(partner)), root: { id: partner, issuer, key: az.b.PublicKey.fromBytes(rootIdEd25519(partner), az.b.SignatureAlgorithm.Ed25519), scope } };
	} catch {
		return undefined;
	}
}

/** Checks the signatures; the ML-DSA key that came along has to match the root ID, then the node keeps it (8.11, PLANUNG DK19). */
function signedByIssuer(az: Authorizer, m: { mandate: Uint8Array; issuerPqKey?: Uint8Array }, issuerId: Uint8Array): boolean {
	const issuer = trustedRoot(az, issuerId)!;
	const key = issuer.pqKey ?? m.issuerPqKey;
	try {
		verifyMandate(m.mandate, key);
	} catch {
		return false;
	}
	if (key && rootPqKeyMatches(issuerId, key)) issuer.pqKey ??= key.slice();
	return true;
}

/**
 * Takes on new mandates of one partner and forgets those that no longer count, and of more than four of the
 * partner those that end first. True: one that still counted is gone.
 */
export function takeMandates(az: Authorizer, fresh: HeldMandate[], nowMs: number): boolean {
	const all = [...az.mandates.filter((h) => mandateCounts(az, h, nowMs)), ...fresh];
	const same = all.filter((h) => equalBytes(h.root.id, fresh[0]!.root.id)).sort((a, b) => b.mandate.until - a.mandate.until);
	const over = same.slice(MAX_PARTNER_MANDATES);
	az.mandates = all.filter((h) => !over.includes(h));
	return over.length > 0;
}

/**
 * What a node stores of a bundle after {@link addToken} (8.7, PLANUNG DK37): only what it has checked. Mandates that
 * did not count here are left out, and keys that do not belong to the root or issuer.
 */
export function checkedBundle(az: Authorizer, peer: Uint8Array, t: TokenBundle): TokenBundle {
	const ref = toHex(tokenRef(t.token));
	const root = az.peers.get(toHex(peer))?.find((x) => x.ref === ref)?.root;
	const fits = (id: Uint8Array | undefined, key: Uint8Array | undefined) => id !== undefined && key !== undefined && rootPqKeyMatches(id, key);
	const mandates = new Map<string, BundleMandate>();
	for (const { mandate, issuerPqKey } of t.mandates ?? []) {
		const id = readMandate(mandate)?.id;
		const held = id && az.mandates.find((h) => h.id === toHex(id));
		if (held && !mandates.get(held.id)?.issuerPqKey) mandates.set(held.id, { mandate: held.bytes, ...(fits(held.mandate.issuer, issuerPqKey) ? { issuerPqKey: issuerPqKey! } : {}) });
	}
	const seal = root && rootIdProfile(root) === "pq" ? t.seal : undefined;
	return { token: t.token, ...(seal ? { seal } : {}), ...(seal && fits(root, t.rootPqKey) ? { rootPqKey: t.rootPqKey! } : {}), ...(mandates.size ? { mandates: [...mandates.values()] } : {}) };
}

/** The partners with a mandate that counts now, each once, with its ML-DSA key if known: whose revocations a node has to know. */
export function partnerRoots(az: Authorizer, nowMs = Date.now()): { rootId: Uint8Array; rootPqKey?: Uint8Array }[] {
	const out = new Map<string, { rootId: Uint8Array; rootPqKey?: Uint8Array }>();
	for (const h of az.mandates) {
		if (trustedRoot(az, h.root.id) || !mandateCounts(az, h, nowMs)) continue;
		const key = h.root.pqKey ?? out.get(toHex(h.root.id))?.rootPqKey;
		out.set(toHex(h.root.id), { rootId: h.root.id, ...(key ? { rootPqKey: key } : {}) });
	}
	return [...out.values()];
}
