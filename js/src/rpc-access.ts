/**
 * Access in the call layer (SPEC 7.1, 8.5, 8.7, 8.8, 8.10): the node parts, admission and
 * tokens, `$token`, `$present`, `$invite`, `$lookup`, revocations and the audit log.
 */
import { isUint, type Value } from "./cbor.ts";
import type { PeerId } from "./identity.ts";
import { FIRST_APP_METHOD_ID, KIND, METHOD } from "./manifest.ts";
import { CODE } from "./callstate.ts";
import { bundleFromValue, bundleValue, tokenRef, type TokenBundle } from "./token.ts";
import type { Access } from "./access.ts";
import type * as AccessFns from "./access.ts";
import type * as AuthorizerFns from "./authorizer.ts";
import type * as PartnerFns from "./authorizer-partner.ts";
import type { Revocation } from "./roots.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { monotonicNow } from "./clock.ts";
import type * as RevocationFns from "./revocations.ts";
import type * as AuditFns from "./audit.ts";
import type * as LookupFns from "./lookup.ts";
import { type RpcConn, closeRpc } from "./rpc.ts";
import { callError, isCallError, type ServiceMethod } from "./rpc-service.ts";
import { afterSending, sendFrame } from "./outbox.ts";
import { refuseHopeless, refuseWaiting, releaseBytes } from "./goaway.ts";
import { handleCall, handleFrame } from "./rpc-inbound.ts";
import { invoke } from "./rpc-outbound.ts";
import { openStream, streamResult, items } from "./stream.ts";

// ---- Access (SPEC 8.5, 8.7, 8.10) ----

/**
 * Parts of the call layer that only a node needs: access and tokens (8.5, 8.7, 8.10),
 * revocations (8.8), audit log (9.3) and `$lookup` (7.1). The modules that create these
 * objects (access.ts, revocations.ts, audit.ts, lookup.ts) hang them in when they are loaded,
 * so a client without them, the browser (WS21), loads none of their files.
 */
export type RpcParts = {
	access?: Pick<typeof AccessFns, "accessOpened" | "accessClosed" | "storeGet" | "storePut"> & Pick<typeof AuthorizerFns, "authorize" | "tokenAdmits" | "addToken" | "revokeBy" | "forgetRevoked" | "rootPqKeyOf"> & Pick<typeof PartnerFns, "checkedBundle" | "partnerRoots">;
	revocations?: Pick<typeof RevocationFns, "addRevocation" | "learnRootPqKeys" | "pollDue" | "pruneRevocations" | "refetchAfterClock" | "revocationsSince" | "setPartnerRoots" | "storedRevocations">;
	audit?: Pick<typeof AuditFns, "audit">;
	lookup?: Pick<typeof LookupFns, "lookupAnswer" | "lookupArgs" | "lookupConnClosed" | "lookupConnOpened">;
};
const parts: RpcParts = {};

/** Hangs in node parts of the call layer (see {@link RpcParts}). */
export function installRpcParts(p: RpcParts): void {
	Object.assign(parts, p);
}

/** The part for a configured object; missing means its module was never loaded. */
export function part<K extends keyof RpcParts>(k: K): NonNullable<RpcParts[K]> {
	const p = parts[k];
	if (!p) throw new Error(`rpc: ${k}.ts not loaded`);
	return p;
}

/** Key of the brake for `$invite` (EL11); undefined over the local transport. */
export function inviteFrom(c: RpcConn): string | undefined {
	const sock = c.sc.socket as typeof c.sc.socket & { relayed?: boolean; via?: { relay?: Uint8Array } };
	if (sock.relayed) return `relay:${sock.via?.relay ? toHex(sock.via.relay) : ""}`;
	const ip = sock.remoteAddress;
	if (ip === undefined) return undefined;
	const v4 = ip.startsWith("::ffff:") && ip.includes(".") ? ip.slice(7) : ip;
	if (!v4.includes(":")) return v4;
	// IPv6: the first 64 bits
	const [head, tail] = v4.split("%")[0]!.split("::");
	const a = head ? head.split(":") : [];
	const b = tail !== undefined && tail !== "" ? tail.split(":") : [];
	const groups = tail === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill("0"), ...b];
	return groups.slice(0, 4).map((g) => parseInt(g || "0", 16).toString(16)).join(":") + "::/64";
}

/**
 * The source whose limits a guest of this relay counts for (12.3, RF2), if the method is open to
 * guests; same key as for the brake of `$invite`, undefined over the local transport. Who still
 * comes with a replaced `appKey` is no guest (2.6).
 */
export function guestFrom(c: RpcConn, method: number): string | undefined {
	return c.access && c.peer && c.service.handlers.get(method)?.guests && !c.sc.oldKey ? inviteFrom(c) : undefined;
}

/**
 * Does this call run without the admission of the peer: from a guest of this relay, or a method for
 * peers this node has dialed itself (2.6)? A server has nothing to show the client that calls it.
 */
export function runsUnadmitted(c: RpcConn, method: number): boolean {
	return guestFrom(c, method) !== undefined || (c.sc.initiator && c.service.handlers.get(method)?.dialed === true);
}

/** The right of a peer to a method: `busy` when the check ended for lack of time (8.5, PLANUNG HL1). */
export type Right = "allow" | "deny" | "busy";
/** Text of `429` for `busy` (8.5). Nothing has run, so the caller may always try again. */
export const BUSY_TEXT = "busy";

/** May the peer call this application method? Without access: yes. */
export function rightTo(c: RpcConn, m: ServiceMethod, args: Value[]): Right {
	if (!c.access) return "allow";
	if (!c.peer) return "deny";
	const d = part("access").authorize(c.access.authorizer, { peer: c.peer, method: m.name, kind: m.kind ?? KIND.call, args, now: new Date() });
	return d.allow ? "allow" : d.busy ? "busy" : "deny";
}

/**
 * Does an incoming call count as `open` in a load report (12.5, PLANUNG BA7)? Only calls of the
 * application: not the protocol methods (`$…`) and not the node's own (`admin.…`, `node.…`,
 * among them `node.load.watch` itself).
 */
export function countsAsLoad(name: string): boolean {
	return !(name.startsWith("$") || name.startsWith("admin.") || name.startsWith("node."));
}

export const isLoadName = (name: string) => name === "node.load.get" || name === "node.load.watch";
/** node.nat.* is open to every admitted peer (12.2); same test as isNatMethod in nat.ts. */
const isNatName = (name: string) => name === "node.nat.observed" || name === "node.nat.dialback" || name === "node.nat.punch" || name === "node.nat.sync";
/**
 * Open to every admitted peer, the method checks the caller itself: node.nat.* (12.2),
 * node.invite.renew (EL17), node.devices.revoke/lost, node.invite.gone (EL24, EL25) and .changed (GR1),
 * node.conn.hold (PLANUNG VM10), node.dht.info (DH17), node.key.sync (2.6).
 */
const FREE_NAMES = new Set(["node.invite.renew", "node.devices.revoke", "node.devices.lost", "node.invite.gone", "node.invite.changed", "node.conn.hold", "node.dht.info", "node.key.sync"]);
export const isFreeName = (name: string) => isNatName(name) || FREE_NAMES.has(name);

/**
 * May the peer call `node.load.*` (12.5, PLANUNG L10)? With its own right, or when it may call at
 * least one application method of the node (not `admin.*`, not `node.*`), checked with empty
 * arguments.
 */
export function rightToLoad(c: RpcConn, m: ServiceMethod): Right {
	let right = rightTo(c, m, []);
	for (const h of c.service.handlers.values()) {
		if (right === "allow") break;
		if (h.id < FIRST_APP_METHOD_ID || h.name.startsWith("admin.") || h.name.startsWith("node.")) continue;
		const r = rightTo(c, h, []);
		if (r !== "deny") right = r;
	}
	return right;
}

/** Counts the peer, loads the tokens from the HELLO and starts the admission deadline. */
export function startAccess(c: RpcConn): void {
	const a = c.access;
	if (!a) return;
	if (!c.peer) {
		closeRpc(c);
		return;
	}
	part("access").accessOpened(a, c.peer);
	c.counted = true;
	// its groups were changed here: with the revoked token it could not come and fetch the new one (SPEC 2)
	for (const b of a.changed?.get(toHex(c.peer)) ?? []) part("access").addToken(a.authorizer, c.peer, b);
	const refs = c.sc.remoteHello?.tokenRefs ?? [];
	c.helloLoading = refs.length > 0;
	if (!c.admitted) {
		c.admitExpire = () => {
			c.helloLoading = false;
			if (admissible(a, c.peer!)) return admit(c);
			if (c.sc.initiator || c.refused) return refuse(c); // own connection: stays open, CALLs get 403
			auditConn(c, "rejected", "admission");
			closeRpc(c);
		};
		c.admitDeadline = Date.now() + a.admissionMs;
		c.admitTimer = setTimeout(c.admitExpire, a.admissionMs);
		c.admitTimer.unref?.();
	} else if (c.helloLoading) {
		// open mode: do not wait for the tokens longer than the deadline
		c.admitTimer = setTimeout(() => {
			c.helloLoading = false;
			flushPending(c);
		}, a.admissionMs);
		c.admitTimer.unref?.();
	}
	c.helloTokens = whileAdmitting(c, async () => {
		// The other side begins its part only with the first message (SPEC 4). It goes out before the tokens are
		// checked here, so that both sides work at the same time and not one after the other.
		if (c.sc.initiator && refs.length > 0) await afterSending(c);
		await loadTokens(c, refs);
		c.helloLoading = false;
		if (admissible(a, c.peer!)) admit(c);
		else if (c.refused) refuse(c);
		if (c.admitted && c.admitTimer) clearTimeout(c.admitTimer);
		flushPending(c);
	});
}

/**
 * Before each call: a peer whose last token was revoked or has ended is no longer admitted (8.10, PLANUNG
 * RE2). The connection stays open, for calls of this node may run over it, and the peer gets 403 until a
 * token of it holds, a new one or, once the clock is right again, the old one (RE10); only `$revocations`
 * goes on, for everybody has to hear of them.
 */
export function checkAdmission(c: RpcConn): void {
	if (!(c.admitted || c.lapsed) || !c.admitExpire || c.closed || admissible(c.access!, c.peer!) === c.admitted) return;
	if (!c.admitted) return admit(c);
	c.admitted = false;
	c.refused = c.lapsed = true;
	auditConn(c, "rejected", "admission");
}

/** Runs `f`, which may admit the peer: until its end the waiting calls of a peer that goes away stay. */
async function whileAdmitting<T>(c: RpcConn, f: () => Promise<T>): Promise<T> {
	c.admitting++;
	try {
		return await f();
	} finally {
		c.admitting--;
		refuseHopeless(c);
	}
}

/**
 * Own outgoing connection after the deadline without admission (8.10): it stays open,
 * deferred and later CALLs of the peer get 403 until it presents a token.
 */
function refuse(c: RpcConn): void {
	if (c.admitted || c.closed) return;
	c.refused = true;
	refuseWaiting(c, CODE.forbidden);
}

/** Admit: process deferred CALLs now. */
function admit(c: RpcConn): void {
	if (c.admitted || c.closed) return;
	c.admitted = true;
	if (c.admitTimer) clearTimeout(c.admitTimer);
	if (c.restTimer) clearTimeout(c.restTimer);
	auditOpen(c);
	flushPending(c);
	if (c.revocations) void pollRevocations(c); // it is asked only from now on
}

/**
 * Admits the peer of `c` if the authorizer has a token of it, e.g. one the node added
 * itself (counter-token of an invitation, PLANUNG IC4); otherwise nothing changes.
 */
export function admitIfTokens(c: RpcConn): void {
	if (c.access && c.peer && admissible(c.access, c.peer)) admit(c);
}

/**
 * Fetches the tokens from the HELLO of the peer that are still missing, e.g. after an invitation: until then
 * the peer has shown none, and a human may take longer to confirm than this node waits (8.7, PLANUNG GZ14).
 */
export async function fetchTokens(c: RpcConn): Promise<void> {
	if (!c.access || !c.peer || c.closed) return;
	await whileAdmitting(c, async () => {
		await loadTokens(c, c.sc.remoteHello?.tokenRefs ?? []);
		admitIfTokens(c);
	});
}

/**
 * Admitted (8.10): with a token that has not ended, or as a known peer of the invitations (PLANUNG IG9: the
 * inviting node and its own devices, own devices), then without rights.
 */
function admissible(a: Access, peer: Uint8Array): boolean {
	return part("access").tokenAdmits(a.authorizer, peer) || (a.known?.has(toHex(peer)) ?? false);
}

/** Longest rest of the admission deadline during `$invite` (EL12, confirmation by a human). */
export const INVITE_REST_MS = 120_000;

/** The admission deadline rests while `$invite` or the connection of a guest runs (EL12, RF2), at most `ms`; of several the longest counts. */
function restAdmission(c: RpcConn, ms: number): void {
	c.resting++;
	if (c.admitted || c.refused || !c.admitExpire || c.admitDeadline === undefined) return;
	const until = Date.now() + ms;
	if (c.admitRest === undefined) {
		if (c.admitTimer) clearTimeout(c.admitTimer);
		c.admitRest = Math.max(0, c.admitDeadline - Date.now());
	} else if (c.restUntil !== undefined && until <= c.restUntil) return;
	c.restUntil = until;
	if (c.restTimer) clearTimeout(c.restTimer);
	c.restTimer = setTimeout(() => resumeAdmission(c), ms);
	c.restTimer.unref?.();
}

/** The deadline runs on with what was left. */
function resumeAdmission(c: RpcConn): void {
	if (c.restTimer) clearTimeout(c.restTimer);
	c.restTimer = undefined;
	if (c.admitRest === undefined || c.admitted || c.closed || !c.admitExpire) return;
	const left = c.admitRest;
	c.admitRest = undefined;
	c.admitDeadline = Date.now() + left;
	c.admitTimer = setTimeout(c.admitExpire, left);
	c.admitTimer.unref?.();
}

/** Runs `f` while the admission deadline rests, at most `ms`; then it runs on with what was left. */
export async function whileResting<T>(c: RpcConn, ms: number, f: () => Promise<T>): Promise<T> {
	restAdmission(c, ms);
	try {
		return await f();
	} finally {
		if (--c.resting === 0 && !c.admitted) resumeAdmission(c);
	}
}

/** `$invite` (ID 7, PLANUNG EL9–EL12): redeem; the token counts as presented. */
export function inviteAnswer(c: RpcConn, args: Value[], signal?: AbortSignal): Promise<Value> {
	const redeem = async () => {
		const r = await c.invite!({ peer: c.peer!, from: inviteFrom(c)!, args, signal });
		const a = c.access;
		if (a && !c.closed) {
			const res = part("access").addToken(a.authorizer, c.peer!, r.bundle);
			if (res === "ok") part("access").storePut(a.store, r.bundle);
			if (admissible(a, c.peer!)) admit(c);
		}
		return r.value;
	};
	return whileResting(c, INVITE_REST_MS, () => whileAdmitting(c, redeem));
}

/**
 * A deferred CALL and what arrived for it; `false`: the connection has to close. This often runs in a
 * timer, where nobody would catch an error: it would end the process (PLANUNG TK2).
 */
function runDeferred(c: RpcConn, p: RpcConn["pending"][number]): boolean {
	try {
		return handleCall(c, p.id, p.method, p.args) && p.frames.every((f) => handleFrame(c, f));
	} catch {
		return false;
	}
}

/**
 * Process deferred CALLs as soon as the peer is admitted and the HELLO tokens are there; those
 * of {@link runsUnadmitted} also without admission. What arrived for them follows.
 */
function flushPending(c: RpcConn): void {
	if (c.closed || c.helloLoading) return;
	const ready = c.admitted ? c.pending : c.pending.filter((p) => runsUnadmitted(c, p.method));
	c.pending = c.admitted ? [] : c.pending.filter((p) => !ready.includes(p));
	for (const p of ready) {
		releaseBytes(c, p, p.held);
		if (!runDeferred(c, p)) {
			closeRpc(c);
			return;
		}
	}
}

/**
 * So many tokens that do not count a node checks on one connection for a peer it may not admit (8.7, PLANUNG
 * DK38): checking costs signatures, and a stranger can write as many as it likes.
 */
export const MAX_REJECTED_TOKENS = 16;

/** Has this peer, who may not be admitted, shown too many tokens that do not count? */
const showedTooMany = (c: RpcConn): boolean => c.rejected >= MAX_REJECTED_TOKENS && !admissible(c.access!, c.peer!);

/** `addToken` with this limit; `limit` beyond it. */
function tryToken(c: RpcConn, b: TokenBundle): AuthorizerFns.AddResult {
	if (showedTooMany(c)) return "limit";
	const res = part("access").addToken(c.access!.authorizer, c.peer!, b);
	if (res !== "ok" && res !== "duplicate") c.rejected++;
	return res;
}

/**
 * Loads tokens for the refs: from the store or with `$token` from the peer (hash checked,
 * 8.7), then `addToken`. At most `tokensPerPeer` refs; errors of single tokens do not count.
 */
async function loadTokens(c: RpcConn, refs: Uint8Array[]): Promise<void> {
	const a = c.access!;
	// a peer that never answers must not keep those waiting who need its tokens (IN15)
	const signal = AbortSignal.timeout(3 * a.admissionMs);
	await Promise.all(
		refs.slice(0, a.authorizer.limits.tokensPerPeer).map(async (ref) => {
			if (!(ref instanceof Uint8Array) || ref.length !== 16) return;
			let b = part("access").storeGet(a.store, ref);
			let res = b && tryToken(c, b);
			// Not there, or stored without a mandate that still counts: the peer may have a newer one (8.13).
			const fetch = !b || res === "mandate" || res === "root";
			if (fetch) {
				if (showedTooMany(c)) return;
				try {
					b = bundleFromValue(await invoke(c, METHOD.token, [ref], signal));
				} catch {
					if (res) auditConn(c, "token", res);
					return;
				}
				if (c.closed) return;
				if (!b || !equalBytes(tokenRef(b.token), ref)) return void auditConn(c, "token", "hash");
				res = tryToken(c, b);
			}
			if (!b) return;
			if (res === "ok" && fetch) part("access").storePut(a.store, part("access").checkedBundle(a.authorizer, c.peer!, b));
			else if (res !== "ok" && res !== "duplicate") auditConn(c, "token", res!);
			if (res !== "ok") return;
			if (b.mandates) learnPartners(c);
			if (b.rootPqKey || b.mandates) learnPqKeys(c);
			if (c.revocations) void pollRevocations(c); // now it is asked, also in the open mode
		}),
	);
}

/**
 * If the authorizer knows a new ML-DSA key, the revocation store uses it to check its
 * waiting entries (11.4). A token that was already revoked there thus drops out again
 * immediately, before admission.
 */
function learnPqKeys(c: RpcConn): void {
	const s = c.revocations;
	const az = c.access?.authorizer;
	if (!s || !az) return;
	const found = part("revocations").learnRootPqKeys(s, (id) => part("access").rootPqKeyOf(az, id));
	if (found.length > 0) part("access").revokeBy(az, found);
}

/**
 * Keeps the revocations of the partners that have a mandate now (8.13, PLANUNG DK24). A token its partner
 * has revoked before drops out at once, if this node has his list; otherwise it asks for it.
 */
function learnPartners(c: RpcConn): void {
	const s = c.revocations;
	const az = c.access?.authorizer;
	if (!s || !az) return;
	const before = s.roots.size;
	syncPartners(s, az);
	if (s.roots.size > before) void pollRevocations(c);
}

function syncPartners(s: RevocationFns.RevocationStore, az: AuthorizerFns.Authorizer): void {
	const { added, gone } = part("revocations").setPartnerRoots(s, part("access").partnerRoots(az));
	if (gone.length) part("access").forgetRevoked(az, gone);
	if (added.length) part("access").revokeBy(az, added);
}

/**
 * Does the peer get to see the tokens of this node (8.7, PLANUNG GZ14)? Only whom this node has dialed,
 * and who may be admitted itself, also in the open mode: they say what the node may do, and in which groups it is.
 * A single one it also shows to whom it has presented it with {@link presentTokens}.
 */
export function showsTokens(c: RpcConn): boolean {
	return c.sc.initiator || !c.access || !c.peer || admissible(c.access, c.peer);
}

/** May the peer fetch what these arguments of `$token` name? */
export function mayFetch(c: RpcConn, args: Value[]): boolean {
	return showsTokens(c) || (args[0] instanceof Uint8Array && c.shown.has(toHex(args[0])));
}

/** `$token(token-ref)`: deliver an own token (7.1). */
export function tokenAnswer(c: RpcConn, args: Value[]): Value {
	const ref = args[0];
	if (args.length !== 1 || !(ref instanceof Uint8Array) || ref.length !== 16) throw callError(CODE.badRequest, "token-ref expected");
	if (!mayFetch(c, args)) throw callError(CODE.forbidden);
	const b = c.own.get(toHex(ref));
	if (!b) throw callError(CODE.notFound);
	return bundleValue(b);
}

/** `$present([* token-ref])`: present tokens later; answers once they are loaded (7.1). */
export async function presentAnswer(c: RpcConn, args: Value[]): Promise<Value> {
	const refs = args[0];
	if (args.length !== 1 || !Array.isArray(refs) || !refs.every((r) => r instanceof Uint8Array && r.length === 16)) throw callError(CODE.badRequest, "list of token-refs expected");
	const { access, peer } = c;
	if (!access || !peer) return null;
	if (showedTooMany(c)) throw callError(CODE.tooMany);
	await whileAdmitting(c, async () => {
		await loadTokens(c, refs as Uint8Array[]);
		if (admissible(access, peer)) admit(c);
	});
	return null;
}

/**
 * `$lookup([peer-id])` (SPEC 7.1): every admitted peer gets the own record;
 * other records only with the `$lookup` right, otherwise 403 or 429 `busy` (like application methods, 8.5).
 */
export async function lookupHandler(c: RpcConn, args: Value[]): Promise<Value> {
	const l = c.lookup!;
	const peer = part("lookup").lookupArgs(args);
	if (!peer) throw callError(CODE.badRequest, "args[0]: peer ID expected");
	const self = equalBytes(peer, l.identity.peerId);
	const right = self ? "allow" : rightTo(c, { name: "$lookup", id: METHOD.lookup, handler: () => null }, args);
	if (right !== "allow") {
		auditConn(c, right === "busy" ? "busy" : "forbidden", "$lookup");
		throw right === "busy" ? callError(CODE.tooMany, BUSY_TEXT) : callError(CODE.forbidden);
	}
	return part("lookup").lookupAnswer(l, peer, true);
}

/** Asks the peer for the record of a peer ID (`$lookup`, 7.1); result unchecked. */
export async function lookupPeer(c: RpcConn, peer: PeerId, signal?: AbortSignal): Promise<Uint8Array[]> {
	const r = await invoke(c, METHOD.lookup, [peer], signal);
	if (!Array.isArray(r) || !r.every((x) => x instanceof Uint8Array)) throw callError(CODE.badRequest, "$lookup: list of records expected");
	return r as Uint8Array[];
}

/** Presents own tokens later (`$present`); the remote side fetches them with `$token`, also if it is not admitted here. */
export async function presentTokens(c: RpcConn, bundles: TokenBundle[], signal?: AbortSignal): Promise<void> {
	for (const b of bundles) {
		const ref = toHex(tokenRef(b.token));
		c.own.set(ref, b);
		c.shown.add(ref);
	}
	await invoke(c, METHOD.present, [bundles.map((b) => tokenRef(b.token))], signal);
}

// ---- Revocation (SPEC 8.8) ----

/** `$revocations(root-id, since)`: entries with `seq > since` as items, result the highest `seq` (`null`: root unknown). */
export async function revocationsAnswer(c: RpcConn, args: Value[], out: (v: Value) => Promise<void>): Promise<Value> {
	const [rootId, since] = args;
	if (args.length !== 2 || !(rootId instanceof Uint8Array) || !isUint(since)) throw callError(CODE.badRequest, "[root-id, since] expected");
	const r = part("revocations").revocationsSince(c.revocations!, rootId, since);
	for (const e of r.entries) await out(e);
	return r.maxSeq;
}

/** How often it looks what is due. */
const lookMs = (s: RevocationFns.RevocationStore) => Math.max(50, Math.min(60_000, s.pollMs / 4));

/** Polls the remote side regularly: at start and then so that each root waits at most `pollMs`. */
export function startRevocationPoll(c: RpcConn): void {
	const s = c.revocations;
	if (!s) return;
	void pollRevocations(c);
	c.pollTimer = setInterval(() => void pollRevocations(c), lookMs(s));
	c.pollTimer.unref?.();
}

/**
 * Does this node ask the peer for revocations (8.8, PLANUNG DK41)? Only whom it has dialed, and who may be
 * admitted: a stranger need not know whose lists it keeps, and has none to offer that would count.
 */
const asksFor = (c: RpcConn): boolean => c.sc.initiator || !c.access || !c.peer || admissible(c.access, c.peer);

/**
 * Polls the remote side for new revocations, for every root for which that is due, or immediately with
 * `force`; `only` this root. Due: this peer was not asked within `pollMs`, and fewer than three others have
 * answered in that time (PLANUNG RE9). New entries go into the store and into the authorizer. Returns the
 * number of new entries.
 */
export async function pollRevocations(c: RpcConn, force = false, only?: Uint8Array): Promise<number> {
	const s = c.revocations;
	if (!s || c.closed) return 0;
	const rv = part("revocations");
	rv.refetchAfterClock(s);
	// Also forget deleted entries (past `until`) in the authorizer (8.8)
	const before = new Set(rv.storedRevocations(s));
	rv.pruneRevocations(s);
	for (const r of rv.storedRevocations(s)) before.delete(r);
	if (c.access && before.size) part("access").forgetRevoked(c.access.authorizer, [...before]);
	let count = 0;
	const revoked = (list: Revocation[]) => {
		count += list.length;
		if (list.length > 0 && c.access) part("access").revokeBy(c.access.authorizer, list);
	};
	if (c.access) {
		const az = c.access.authorizer;
		syncPartners(s, az);
		revoked(rv.learnRootPqKeys(s, (id) => part("access").rootPqKeyOf(az, id)));
	}
	if (!asksFor(c)) return count;
	const peer = c.peer ? toHex(c.peer) : "";
	for (const root of s.roots.values()) {
		const now = monotonicNow();
		if (only && !equalBytes(only, root.rootId)) continue;
		if (only && root.polling) {
			// the other side may have answered that poll before it had what this one is about (PLANUNG IW1)
			const added: Revocation[] = [];
			await pollRoot(c, s, root.rootId, root.gapless, added);
			revoked(added);
			continue;
		}
		if (root.polling || (!force && !rv.pollDue(s, root, peer, now))) continue;
		root.polling = true;
		const round = root.round;
		const added: Revocation[] = [];
		const answer = await pollRoot(c, s, root.rootId, Math.max(root.gapless, root.asked.get(peer)?.from ?? 0), added);
		root.polling = false;
		// The authorizer learns them now: the poll of the next root may take long (PLANUNG TK3).
		revoked(added);
		if (root.round !== round) continue; // since then everybody is to be asked again
		// Whoever has nothing to say is left alone for the interval, others may be asked right away.
		const soon = answer === "failed" || typeof answer === "number" || (answer === "useless" && added.length > 0);
		root.asked.set(peer, {
			again: soon ? monotonicNow() + lookMs(s) / 2 : (answer === "counts" ? now : monotonicNow()) + s.pollMs,
			counts: answer === "counts",
			...(typeof answer === "number" ? { from: answer } : {}),
		});
	}
	return count;
}

/**
 * Reads one answer to `$revocations` from `since` on and adds new ones to `added`. `counts`: complete;
 * `unknown`: the other side does not know the root or does not offer `$revocations`; `useless`: not there in
 * time, or an entry that is invalid or not in order; `failed`: any other error. A number: cut off after this
 * `seq`, for one poll takes only so many entries.
 */
async function pollRoot(c: RpcConn, s: RevocationFns.RevocationStore, rootId: Uint8Array, since: number, added: Revocation[]): Promise<"counts" | "unknown" | "useless" | "failed" | number> {
	const limit = AbortSignal.timeout(s.answerMs);
	try {
		const st = await openStream(c, METHOD.revocations, KIND.output, [rootId, since], limit);
		let n = 0;
		let last = since;
		for await (const v of items(st, limit)) {
			if (++n > s.perPoll) return last; // leaving the loop cancels the call
			const r = v instanceof Uint8Array ? part("revocations").addRevocation(s, v) : undefined;
			if (r?.result === "ok") added.push(r.revocation!);
			// a node stores only what it has verified, and gives it in order: whoever repeats an entry would never end
			if (!r?.revocation || r.revocation.seq <= last) return "useless";
			last = r.revocation.seq;
			if (r.result === "full") return "counts";
		}
		return (await streamResult(st, limit)) === null ? "unknown" : "counts";
	} catch (e) {
		if (limit.aborted) return "useless";
		return isCallError(e, CODE.notFound) ? "unknown" : "failed";
	}
}

/**
 * Entry in the audit log (9.3) with the peer ID of this connection. The IP address only for
 * connection events (`conn`, `rejected`, `open`), not for calls and tokens.
 */
export function auditConn(c: RpcConn, kind: "forbidden" | "busy" | "token" | "conn" | "rejected" | "open" | "call", detail: string): void {
	if (!c.audit) return;
	const ip = kind === "conn" || kind === "rejected" || kind === "open" ? c.sc.socket.remoteAddress : undefined;
	part("audit").audit(c.audit, kind, { peer: c.peer, ip, detail });
}

/** The peer is admitted (LF11): `in` it connected, `out` this node did, `local` over the local transport. */
export function auditOpen(c: RpcConn): void {
	auditConn(c, "open", !c.access ? "local" : c.sc.initiator ? "out" : "in");
}

/**
 * A call or NOTIFY is accepted (LF11): only its name; not the protocol methods and not `node.*`,
 * except a port forwarding: it leads to a program behind the node (PW8).
 */
export function auditCall(c: RpcConn, name: string): void {
	if (name === "node.forward.open" || (!name.startsWith("$") && !name.startsWith("node."))) auditConn(c, "call", name);
}
