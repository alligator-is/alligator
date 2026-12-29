/**
 * Calls (SPEC 6, Appendix E): kind 0 and streams with credits. The state of each call
 * comes from callstate.ts; NOTIFY has no state. A connection is a simple state object;
 * everything else is functions.
 */
import type { Value } from "./cbor.ts";
import type { PeerId } from "./identity.ts";
import { KIND, METHOD, type ManifestCache, type Method } from "./manifest.ts";
import { destroy, mayInitiate, type SecureConn } from "./secure.ts";
import { CODE, newCallState } from "./callstate.ts";
import { tokenRef, type TokenBundle } from "./token.ts";
import type { Access } from "./access.ts";
import { toHex } from "./bytes.ts";
import { monotonicNow } from "./clock.ts";
import type { RevocationStore } from "./revocations.ts";
import type { AuditLog } from "./audit.ts";
import type { Lookup, LookupConn } from "./lookup.ts";
import { isCallError, type Service, createService } from "./rpc-service.ts";
import { DEFAULT_WRITE_TIMEOUT_MS, dropOutbox, endOutbox, newOutbox, type Outbox, sendFrame } from "./outbox.ts";
import { type CallEntry, stepEntry } from "./rpc-calls.ts";
import { readLoop } from "./rpc-inbound.ts";
import { finalOf, invoke } from "./rpc-outbound.ts";
import { GOAWAY, sendGoaway, goawayRpc, wakeReader } from "./goaway.ts";
import { auditOpen, part, startAccess, startRevocationPoll } from "./rpc-access.ts";
import type { WaitingCall } from "./waiting.ts";
export { type CallError, callError, isCallError, type Call, type Handler, type StreamHandler, type ServiceMethod, type Service, createService } from "./rpc-service.ts";
export { truncateUtf8 } from "./frames.ts";
export { notifyId, notifyName, invoke, remoteManifest, invokeName, describe, describeIn, remoteDescription, sameValue } from "./rpc-outbound.ts";
export { type Stream, openStream, openStreamName, streamSend, streamCloseSend, streamRecv, streamResult, checkResult, validateStream, describedSchema, streamCancel, streamEnded, items, streamBuffered } from "./stream.ts";
export { DEFAULT_WRITE_TIMEOUT_MS, MAX_WAITING, SEND_HIGH, waitingBytes } from "./outbox.ts";
export { DEFAULT_DRAIN_GRACE_MS, valueSize, bufferedBytes, openCalls, loadCalls, drainRpc, GOAWAY, sendGoaway, goawayRpc, goingAway } from "./goaway.ts";
export { type RpcParts, installRpcParts, admitIfTokens, fetchTokens, INVITE_REST_MS, lookupPeer, presentTokens, showsTokens, MAX_REVOCATIONS_PER_POLL, pollRevocations } from "./rpc-access.ts";

export { hasDatagrams, MAX_FAST_FRAME } from "./fast.ts";
export { CODE, FIRST_APP_ERROR_CODE, receivedCode, sendableCode } from "./callstate.ts";

/** Default limit of open incoming calls per connection (SPEC 6.5). */
export const DEFAULT_MAX_INBOUND = 64;
/** Default limit of own open calls per connection; further ones wait (SPEC 6.5). */
export const DEFAULT_MAX_OUTBOUND = 64;
/** A connection without open calls closes after this long (SPEC 9.2). */
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
/** Calls open and nothing received for this long → `$ping` (SPEC 4, PLANUNG LB2). */
export const DEFAULT_PING_AFTER_MS = 30_000;
/** No answer to `$ping` for this long → the connection is lost. */
export const DEFAULT_PING_TIMEOUT_MS = 30_000;
/** Maximum duration of handlers for calls and NOTIFY, and of a blocked send (SPEC 4). */
export const DEFAULT_HANDLER_TIMEOUT_MS = 5 * 60_000;
/** Byte budget per connection for ITEMs not yet taken (SPEC 6.5, 9.2). */
export const DEFAULT_MAX_BUFFERED = 8 * 1024 * 1024;

/**
 * Configuration of the call layer on a connection: limits, timeouts, manifest cache, error
 * hook, output check, access and own tokens. Missing values get the defaults above.
 */
export type RpcConfig = {
	/** Open incoming calls (SPEC 6.5); default 64. */
	maxInbound?: number;
	/** Own open calls; further ones wait (SPEC 6.5); default 64. */
	maxOutbound?: number;
	/** Close without open calls (SPEC 9.2); default 5 min, 0 = never. */
	idleTimeoutMs?: number;
	/**
	 * Byte budget for ITEMs the application has not taken yet (SPEC 6.5, 9.2);
	 * above it, nothing more is read from the socket. Default 8 MB.
	 */
	maxBufferedBytes?: number;
	/** Cache for the remote side's manifests, for several connections; a node has one for all (SPEC 7). Default: none. */
	cache?: ManifestCache;
	/**
	 * Reports errors of own handlers that do not go to the remote side (SPEC 6.2, 9.3): errors
	 * and crashes of NOTIFY handlers and everything that goes out as `ERROR 500`. For
	 * logging; the hook must not send anything.
	 */
	onHandlerError?: (method: string, error: unknown) => void;
	/**
	 * Check own results and items against `result` and `item` from `$describe` before
	 * sending (SPEC 9.3): a violation goes out as `ERROR 500` without text, the place only
	 * to `onHandlerError`. Default on; off only when the check is too expensive.
	 */
	checkOutput?: boolean;
	/**
	 * Access of the node (SPEC 8.5, 8.10; access.ts): load tokens, admit, check every
	 * call. Without access everything is allowed (only for tests and local tools).
	 */
	access?: Access;
	/** Own tokens: their refs go into the HELLO, `$token` delivers them (8.7). */
	tokens?: TokenBundle[];
	/**
	 * The own tokens for a connection to one peer (8.7, PLANUNG EL26): replaces `tokens` once
	 * the peer is known (HELLO_R, `$token`, `$present`).
	 */
	tokensFor?: (peer: PeerId) => TokenBundle[];
	/**
	 * Revocations of the node (SPEC 8.8; revocations.ts): answers `$revocations` and polls
	 * the remote side at most once per interval per root. New entries go into
	 * the authorizer of `access`.
	 */
	revocations?: RevocationStore;
	/**
	 * Audit log of the node (SPEC 9.3; audit.ts): 403, invalid tokens, connection errors
	 * and connections that do not make the admission deadline. `serveNode` also writes
	 * the rejected connections (9.2) into it.
	 */
	audit?: AuditLog;
	/**
	 * Addresses of the node (SPEC 2, 7.1; lookup.ts): answers `$lookup` with the own
	 * record or the record store; every connection registers there for the single hop.
	 */
	lookup?: Lookup;
	/** Calls open (own or incoming) and nothing received for this long → `$ping` (SPEC 4, PLANUNG LB2); default 30 s, 0 = never. */
	pingAfterMs?: number;
	/** No answer to `$ping` for this long → connection lost (502 locally); default 30 s. */
	pingTimeoutMs?: number;
	/** Something waits to go out and the peer takes nothing for this long → connection lost (SPEC 6.5); default 30 s. */
	writeTimeoutMs?: number;
	/**
	 * Maximum duration of handlers for calls and NOTIFY, and of a blocked send in a stream
	 * (PLANUNG LB3/LB4); `timeoutS` in `$describe` replaces it per method. Default 5 min, 0 = never.
	 */
	handlerTimeoutMs?: number;
	/**
	 * Answers `$invite` (ID 7, PLANUNG EL9–EL12) on connections over the network; without
	 * it `$invite` is `ERROR 404`. Set by the node from node.json with `invite`.
	 */
	invite?: InviteHook;
};

/**
 * Redeeming an invitation (`$invite`, PLANUNG EL9): `peer` is the caller, `from` the key of
 * the brake (EL11: IPv4 address, IPv6 /64 or `relay:<peer-id hex>`), `args` the arguments.
 * Returns the result and the token the caller now holds; it counts as presented (EL12).
 */
export type InviteHook = (q: { peer: PeerId; from: string; args: Value[]; signal?: AbortSignal }) => Promise<{ value: Value; bundle: TokenBundle }>;

/** A connection over which both sides send calls. */
export type RpcConn = {
	sc: SecureConn;
	peer: PeerId | undefined;
	service: Service;
	maxInbound: number;
	maxOutbound: number;
	/** Calls waiting for a free slot (SPEC 6.5). */
	waiters: Array<() => void>;
	idleTimeoutMs: number;
	/** Bytes of ITEMs not yet taken and budget (SPEC 6.5) */
	buffered: number;
	maxBuffered: number;
	/** Read loop waits until the budget is free again */
	readWaiter?: () => void;
	/** until when it last waited: what the peer sent meanwhile was not read, so no `$ping` counts against it */
	lastPause: number;
	cache?: ManifestCache;
	/** Manifest of the other side, once it is known. */
	manifest?: Method[];
	/** It came from `cache`: the other side has let this side in before, over another connection. */
	known: boolean;
	/** own calls, until the ID is free */
	out: Map<number, CallEntry>;
	/** incoming calls, until DONE/ERROR is sent */
	in: Map<number, CallEntry>;
	/** running handlers for NOTIFY; count like open calls (SPEC 6.5) */
	notes: Set<AbortController>;
	onHandlerError?: (method: string, error: unknown) => void;
	checkOutput: boolean;
	live: Promise<void>;
	setLive: () => void;
	closed: boolean;
	done: Promise<void>;
	setDone: () => void;
	last: number;
	/** when it was set up (monotonic, ms; for 5.2) */
	opened: number;
	/** roots (hex) the other side does not know, with the time of its answer (monotonic, ms; 8.8) */
	unknownRoots: Map<string, number>;
	/** Tokens of the peer that did not count, for {@link MAX_REJECTED_TOKENS}. */
	rejected: number;
	/** last received message (for `$ping`, LB2) */
	lastRecv: number;
	/** the other side has answered a call of this side: it lets this side in (8.10) */
	answered: boolean;
	/** ID of the `$ping` under way; it takes no slot under maxOutbound */
	pingId?: number;
	pingAfterMs: number;
	pingTimeoutMs: number;
	handlerTimeoutMs: number;
	pingTimer?: ReturnType<typeof setInterval>;
	idleTimer?: ReturnType<typeof setInterval>;
	firstTimer?: ReturnType<typeof setTimeout>;
	/** Is draining (SPEC 5.2) or going away: no new own calls, closes once nothing is open. */
	draining: boolean;
	drainTimer?: ReturnType<typeof setInterval>;
	/** Reason of the own `$goaway`, once sent (PLANUNG VM11): later CALLs get `421`. */
	goawaySent?: number;
	/** Reason of the other side's `$goaway`, once received: no new own calls here. */
	goawayRecv?: number;
	/** Own `$fast` sent (5.7). */
	fastTold?: boolean;
	/** From `$fast` of the other side: its methods that take fast data. */
	peerFast?: Set<number>;
	/** From there, too: `queue` of its methods. */
	peerQueues?: Map<number, number>;
	/** Bytes of the own fast items that wait, of all calls. */
	fastBytes?: number;
	/** Called once when one side says `$goaway` (for the connection manager, VM13). */
	onGoingAway?: () => void;
	/** Settles once one side has said `$goaway` (e.g. a hold ends then, PLANUNG VM10). */
	away: Promise<void>;
	setAway: () => void;
	/** The write side is closed (graceful close): nothing more goes out. */
	ended: boolean;
	/** what waits to go out (SPEC 5, 6.5) */
	outbox: Outbox;
	sentMessages: number;
	sentFrames: number;
	access?: Access;
	/** peer counted at `access` (accessOpened) */
	counted: boolean;
	/** own tokens by token-ref (hex) */
	own: Map<string, TokenBundle>;
	/** refs (hex) of the own tokens presented here with `$present`: the peer may fetch them (8.7) */
	shown: Set<string>;
	/** closed mode: peer admitted (8.10) */
	admitted: boolean;
	/** tokens from the HELLO are still loading: CALLs wait (8.7), at most until the deadline */
	helloLoading: boolean;
	/** Settles once the tokens from the remote HELLO are loaded (or failed); e.g. groups (4e.6). */
	helloTokens?: Promise<void>;
	/** CALLs deferred before admission or during helloLoading, with what arrived for them */
	pending: WaitingCall[];
	admitTimer?: ReturnType<typeof setTimeout>;
	/** was admitted and has lost its last token since (8.10) */
	lapsed?: boolean;
	/** asks again for the rights of running streams (`rpc-rights.ts`) */
	rightsTimer?: ReturnType<typeof setInterval>;
	/** CALLs get 403 (8.10): own outgoing connection after the deadline without admission, or the peer lost its last token */
	refused?: boolean;
	revocations?: RevocationStore;
	pollTimer?: ReturnType<typeof setInterval>;
	audit?: AuditLog;
	lookup?: Lookup;
	lookupConn?: LookupConn;
	invite?: InviteHook;
	/** running calls (`$invite`, guests of a relay) during which the admission deadline rests (EL12, RF2) */
	resting: number;
	/** What runs and may still admit the peer: loading the tokens of its HELLO, `$present`, `$invite`. */
	admitting: number;
	/** end of the admission deadline (ms) and what happens then; for the pause (EL12) */
	admitDeadline?: number;
	admitExpire?: () => void;
	admitRest?: number;
	restUntil?: number;
	restTimer?: ReturnType<typeof setTimeout>;
};

/** The own tokens for a connection to `peer`: `tokensFor` if set, otherwise `tokens` (8.7). */
export function ownTokens(cfg: Pick<RpcConfig, "tokens" | "tokensFor">, peer: PeerId | undefined): TokenBundle[] {
	return cfg.tokensFor && peer ? cfg.tokensFor(peer) : (cfg.tokens ?? []);
}

/** A dialed connection over which nothing has gone out by then sends an empty message (ms). */
export const FIRST_MESSAGE_AFTER_MS = 2000;

/** Starts the call layer on a connection after the HELLO. */
export function serveRpc(sc: SecureConn, service: Service | undefined, cfg: RpcConfig = {}): RpcConn {
	let setLive!: () => void;
	let setDone!: () => void;
	let setAway!: () => void;
	const c: RpcConn = {
		sc,
		peer: sc.remotePeerId,
		service: service ?? createService([]),
		maxInbound: cfg.maxInbound ?? DEFAULT_MAX_INBOUND,
		maxOutbound: Math.max(1, cfg.maxOutbound ?? DEFAULT_MAX_OUTBOUND),
		waiters: [],
		idleTimeoutMs: cfg.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
		buffered: 0,
		maxBuffered: cfg.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED,
		cache: cfg.cache,
		known: false,
		out: new Map(),
		in: new Map(),
		notes: new Set(),
		onHandlerError: cfg.onHandlerError,
		checkOutput: cfg.checkOutput ?? true,
		live: new Promise((r) => (setLive = r)),
		setLive: () => setLive(),
		closed: false,
		done: new Promise((r) => (setDone = r)),
		setDone: () => setDone(),
		away: new Promise((r) => (setAway = r)),
		setAway: () => setAway(),
		last: Date.now(),
		opened: monotonicNow(),
		unknownRoots: new Map(),
		rejected: 0,
		lastRecv: Date.now(),
		answered: false,
		lastPause: 0,
		pingAfterMs: cfg.pingAfterMs ?? DEFAULT_PING_AFTER_MS,
		pingTimeoutMs: cfg.pingTimeoutMs || DEFAULT_PING_TIMEOUT_MS,
		handlerTimeoutMs: cfg.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS,
		draining: false,
		ended: false,
		outbox: newOutbox(cfg.writeTimeoutMs || DEFAULT_WRITE_TIMEOUT_MS),
		sentMessages: 0,
		sentFrames: 0,
		access: cfg.access,
		counted: false,
		own: new Map(ownTokens(cfg, sc.remotePeerId).map((b) => [toHex(tokenRef(b.token)), b])),
		shown: new Set(),
		// who still comes with a replaced appKey gets nothing without a token (2.6)
		admitted: !cfg.access || (cfg.access.mode === "open" && !sc.oldKey),
		helloLoading: false,
		pending: [],
		revocations: cfg.revocations,
		audit: cfg.audit,
		lookup: cfg.lookup,
		invite: cfg.invite,
		resting: 0,
		admitting: 0,
	};
	if (mayInitiate(sc)) c.setLive();
	if (c.lookup && c.peer) {
		c.lookupConn = { peer: c.peer, ask: (p, signal) => invoke(c, METHOD.lookup, [p], signal), ready: () => !c.closed && mayInitiate(c.sc) };
		part("lookup").lookupConnOpened(c.lookup, c.lookupConn);
	}
	if (c.admitted) auditOpen(c); // open mode and the local transport admit at once
	startAccess(c);
	startRevocationPoll(c);
	void readLoop(c);
	if (c.idleTimeoutMs > 0) {
		c.idleTimer = setInterval(() => {
			if (c.in.size === 0 && c.out.size === 0 && c.notes.size === 0 && Date.now() - c.last >= c.idleTimeoutMs) void goawayRpc(c, GOAWAY.idle);
		}, Math.max(10, c.idleTimeoutMs / 4));
		c.idleTimer.unref?.();
	}
	// The other side counts a connection only from the first message on and closes it if none comes (SPEC 4,
	// PLANUNG HS1). A pool sends one at once over the connection it keeps; this is for everybody else.
	if (sc.initiator) {
		c.firstTimer = setTimeout(() => {
			if (!c.closed && c.sentMessages === 0) sendFrame(c, { type: "pad", bytes: new Uint8Array(0) });
		}, FIRST_MESSAGE_AFTER_MS);
		c.firstTimer.unref?.();
	}
	// Sign of life while calls are open (SPEC 4, LB2); idle connections never ping (0 bytes).
	if (c.pingAfterMs > 0) {
		c.pingTimer = setInterval(() => {
			if (c.pingId === undefined && !c.readWaiter && pingWanted(c) && Date.now() - c.lastRecv >= c.pingAfterMs) void pingRpc(c);
		}, Math.max(5, c.pingAfterMs / 4));
		c.pingTimer.unref?.();
	}
	return c;
}

/** Calls are open that want a sign of life; a hold does not (PLANUNG VM10: 0 bytes while idle). */
function pingWanted(c: RpcConn): boolean {
	for (const e of c.in.values()) if (!e.quiet) return true;
	for (const e of c.out.values()) if (!e.quiet) return true;
	return false;
}

/**
 * `$ping` without a slot under maxOutbound (64 quiet streams must not hold it up); any
 * answer counts, also an ERROR. No answer within pingTimeoutMs → closed (502 locally). `goneMs` is shorter,
 * and then anything that comes counts: over a slow line the answer waits behind the data of a call.
 */
export async function pingRpc(c: RpcConn, goneMs?: number): Promise<void> {
	let id = c.sc.initiator ? 1 : 0;
	while (c.out.has(id)) id += 2;
	const e: CallEntry = { id, method: METHOD.ping, callee: false, st: newCallState(false, KIND.call, id), items: [], sizes: [], held: 0, inDone: false, waiters: [] };
	c.pingId = id;
	c.out.set(id, e);
	sendFrame(c, { type: "call", id, method: METHOD.ping, args: [] });
	const signal = AbortSignal.timeout(Math.min(c.pingTimeoutMs, goneMs ?? c.pingTimeoutMs));
	const start = Date.now();
	try {
		await finalOf(c, e, signal);
	} catch (err) {
		// this side has not read meanwhile (6.5): the answer may be waiting
		if (signal.aborted && (c.readWaiter || c.lastPause >= start)) return;
		if (signal.aborted && goneMs !== undefined && c.lastRecv >= start) return;
		if (signal.aborted || isCallError(err, CODE.connectionLost)) return closeRpc(c); // lost: open calls end with 502
	} finally {
		if (c.pingId === id) c.pingId = undefined;
	}
}
/**
 * Ends the connection gracefully (SPEC 6.6): frames already queued still go out, then the
 * write side closes (the other side sees the end and closes too); waits at most `timeoutMs`
 * for that, then ends it like {@link closeRpc}. Open calls end with 502.
 */
export async function closeRpcGracefully(c: RpcConn, timeoutMs = 2000): Promise<void> {
	if (c.closed) return;
	if (c.ended) return void (await c.done);
	sendGoaway(c, GOAWAY.end); // the other side learns that later CALLs were not run (VM12)
	endOutbox(c); // Node also ends the write side of a named pipe (local transport, 11.1)
	if (c.closed) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([c.done, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
	clearTimeout(timer);
	closeRpc(c);
}

/** Ends the connection; open calls end locally with 502. */
export function closeRpc(c: RpcConn): void {
	if (c.closed) return;
	c.closed = true;
	if (c.admitTimer) clearTimeout(c.admitTimer);
	if (c.pollTimer) clearInterval(c.pollTimer);
	if (c.rightsTimer) clearInterval(c.rightsTimer);
	if (c.counted) part("access").accessClosed(c.access!, c.peer!);
	if (c.lookupConn) part("lookup").lookupConnClosed(c.lookup!, c.lookupConn);
	c.pending.length = 0;
	if (c.idleTimer) clearInterval(c.idleTimer);
	if (c.pingTimer) clearInterval(c.pingTimer);
	if (c.firstTimer) clearTimeout(c.firstTimer);
	if (c.drainTimer) clearInterval(c.drainTimer);
	destroy(c.sc);
	for (const e of [...c.out.values(), ...c.in.values()]) stepEntry(c, e, { type: "conn_lost" });
	for (const ac of c.notes) ac.abort();
	for (const w of c.waiters.splice(0)) w();
	dropOutbox(c);
	wakeReader(c);
	c.setDone();
}

/** How many Noise messages and frames were sent. */
export function sentStats(c: RpcConn): { messages: number; frames: number } {
	return { messages: c.sentMessages, frames: c.sentFrames };
}
