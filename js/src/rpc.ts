/**
 * Calls (SPEC 6, Appendix E): kind 0 and streams with credits. The state of each call
 * comes from callstate.ts; NOTIFY has no state. A connection is a simple state object;
 * everything else is functions.
 */
import { checkSchema, describeFault, schemaMessage } from "./schema.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { encodeValue, type Value } from "./cbor.ts";
import { isAlligatorError, alligatorError, type AlligatorError } from "./errors.ts";
import type { PeerId } from "./identity.ts";
import { EMPTY_MANIFEST_HASH } from "./hello.ts";
import { cacheGet, cachePut, createManifestCache, decodeManifest, encodeManifest, findMethod, FIRST_APP_METHOD_ID, KIND, manifestHash, METHOD, verifyManifest, type ManifestCache, type Method } from "./manifest.ts";
import { bundle, padMessage } from "./bundle.ts";
import { MAX_PLAINTEXT, mayInitiate, recv, send, type SecureConn } from "./secure.ts";
import { callActive, CODE, newCallState, sendableCode, stepCall, type CallEvent, type CallState, type CallStep } from "./callstate.ts";
import { bundleFromValue, bundleValue, tokenRef, type TokenBundle } from "./token.ts";
import type { Access } from "./access.ts";
import type * as AccessFns from "./access.ts";
import type * as AuthorizerFns from "./authorizer.ts";
import { equalBytes, toHex, utf8Length } from "./bytes.ts";
import type { RevocationStore } from "./revocations.ts";
import type * as RevocationFns from "./revocations.ts";
import type { AuditLog } from "./audit.ts";
import type * as AuditFns from "./audit.ts";
import type { Lookup, LookupConn } from "./lookup.ts";
import type * as LookupFns from "./lookup.ts";

/**
 * Parts of the call layer that only a node needs: access and tokens (8.5, 8.7, 8.10),
 * revocations (8.8), audit log (9.3) and `$lookup` (7.1). The modules that create these
 * objects (access.ts, revocations.ts, audit.ts, lookup.ts) hang them in when they are loaded,
 * so a client without them, the browser (WS21), loads none of their files.
 */
export type RpcParts = {
	access?: Pick<typeof AccessFns, "accessOpened" | "accessClosed" | "storeGet" | "storePut"> & Pick<typeof AuthorizerFns, "authorize" | "peerTokenCount" | "addToken" | "revoke" | "forgetRevoked" | "rootPqKeyOf">;
	revocations?: Pick<typeof RevocationFns, "addRevocation" | "learnRootPqKeys" | "pruneRevocations" | "revocationsSince" | "revokedIds">;
	audit?: Pick<typeof AuditFns, "audit">;
	lookup?: Pick<typeof LookupFns, "lookupAnswer" | "lookupArgs" | "lookupConnClosed" | "lookupConnOpened">;
};
const parts: RpcParts = {};

/** Hangs in node parts of the call layer (see {@link RpcParts}). */
export function installRpcParts(p: RpcParts): void {
	Object.assign(parts, p);
}

/** The part for a configured object; missing means its module was never loaded. */
function part<K extends keyof RpcParts>(k: K): NonNullable<RpcParts[K]> {
	const p = parts[k];
	if (!p) throw new Error(`rpc: ${k}.ts not loaded`);
	return p;
}

/** Runs `f` in the next round of the event loop (Node: setImmediate, browser: a task). */
const nextTick: (f: () => void) => void = typeof setImmediate === "function" ? (f) => void setImmediate(f) : (f) => void setTimeout(f, 0);

export { CODE, FIRST_APP_ERROR_CODE, receivedCode, sendableCode } from "./callstate.ts";

export const DEFAULT_MAX_INBOUND = 64;
export const DEFAULT_MAX_OUTBOUND = 64;
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
/** Calls open and nothing received for this long → `$ping` (SPEC 4, PLANUNG LB2). */
export const DEFAULT_PING_AFTER_MS = 30_000;
/** No answer to `$ping` for this long → the connection is lost. */
export const DEFAULT_PING_TIMEOUT_MS = 30_000;
/** Maximum duration of handlers for calls and NOTIFY, and of a blocked send (SPEC 4). */
export const DEFAULT_HANDLER_TIMEOUT_MS = 5 * 60_000;
/** Byte budget per connection for ITEMs not yet taken (SPEC 6.5, 9.2). */
export const DEFAULT_MAX_BUFFERED = 8 * 1024 * 1024;
/** Wait time before a draining connection without open calls closes (SPEC 5.2). */
export const DEFAULT_DRAIN_GRACE_MS = 2_000;
const MESSAGE_MAX = 1024;

/** Result of a call that ends with ERROR. Handlers throw it for a specific code. */
export type CallError = AlligatorError & { callCode: number; callMessage?: string };

export function callError(callCode: number, callMessage?: string): CallError {
	return Object.assign(alligatorError("call", callMessage ? `call ended with ${callCode}: ${callMessage}` : `call ended with ${callCode}`), { callCode, callMessage });
}

export function isCallError(e: unknown, callCode?: number): e is CallError {
	return e instanceof Error && typeof (e as CallError).callCode === "number" && (callCode === undefined || (e as CallError).callCode === callCode);
}

/** An incoming call for the handler. */
export type Call = { peer: PeerId | undefined; method: string; args: Value[]; conn: RpcConn };
/** Handler for kind 0; `signal` fires on cancellation or end of the connection. */
export type Handler = (call: Call, signal: AbortSignal) => Value | Promise<Value>;
/**
 * Handler for kind 1 to 3 (SPEC 6): `input` yields the input up to its DONE (empty for
 * kind 2), `output` sends an item and waits while there is no credit (error for kind 1);
 * the return value is the result.
 */
export type StreamHandler = (call: Call, input: AsyncIterable<Value>, output: (value: Value) => Promise<void>, signal: AbortSignal) => Value | Promise<Value>;
export type ServiceMethod = { name: string; id: number; kind?: number; handler?: Handler; stream?: StreamHandler; describe?: { [key: string]: Value } };

/** What a node offers: manifest, handlers and descriptions. */
export type Service = {
	manifest: Method[];
	manifestBytes: Uint8Array;
	manifestHash: Uint8Array;
	handlers: Map<number, ServiceMethod>;
	describe: { [name: string]: Value };
};

/**
 * Checks the methods and builds manifest and hash. kind 0 and 4 (NOTIFY) need `handler`,
 * kind 1 to 3 `stream`. For NOTIFY the handler's result is discarded.
 */
export function createService(methods: ServiceMethod[]): Service {
	for (const m of methods) {
		const kind = m.kind ?? KIND.call;
		const ok = kind === KIND.call || kind === KIND.notify ? !!m.handler && !m.stream : kind >= KIND.input && kind <= KIND.duplex && !!m.stream && !m.handler;
		if (!ok) throw alligatorError("manifest", `method ${m.name}: handler does not match kind ${kind}`);
		// Check schemas already on creation (7.2): a broken schema would make every call fail
		const bad = m.describe === undefined ? undefined : describeFault(m.describe);
		if (bad) throw alligatorError("manifest", `method ${m.name}: schema ${bad}`);
	}
	const manifestBytes = encodeManifest(methods.map((m) => ({ name: m.name, id: m.id, kind: m.kind ?? KIND.call })));
	const describe: { [name: string]: Value } = {};
	for (const m of methods) if (m.describe) describe[m.name] = m.describe;
	return { manifest: decodeManifest(manifestBytes), manifestBytes, manifestHash: manifestHash(manifestBytes), handlers: new Map(methods.map((m) => [m.id, m])), describe };
}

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
	/** Cache for the remote side's manifests; default: a separate one per connection. */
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

/** Key of the brake for `$invite` (EL11); undefined over the local transport. */
function inviteFrom(c: RpcConn): string | undefined {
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
 * A call on one side: the state from callstate.ts and what the application still
 * has to take.
 */
type CallEntry = {
	readonly id: number;
	readonly callee: boolean;
	st: CallState;
	/** received ITEMs; at most as many as credits are granted */
	items: Value[];
	/** estimated size of each ITEM in `items` */
	sizes: number[];
	/** bytes of this call that still count in the connection's budget */
	held: number;
	/** caller: result or error for the application */
	final?: { value?: Value; error?: Error };
	/** callee: input ended with DONE */
	inDone: boolean;
	/** callee: schema of the input stream's items (`input`, 7.2) */
	input?: Value;
	/**
	 * Schemas of the output (`item`, `result`; 7.2, 9.3): the callee checks what it sends,
	 * the caller with `validate` what it receives.
	 */
	itemSchema?: Value;
	resultSchema?: Value;
	/** first violation of `itemSchema`/`resultSchema`; the call ends with it */
	outFault?: AlligatorError;
	/** waiting for the next change */
	waiters: Array<() => void>;
	/** callee: cancel the handler */
	ac?: AbortController;
	/** callee: longest wait for credits when sending (LB4); 0 = none */
	sendTimeoutMs?: number;
};

/** A running call with a stream, the same structure on both sides. */
export type Stream = { readonly conn: RpcConn; readonly entry: CallEntry };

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
	cache: ManifestCache;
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
	/** last received message (for `$ping`, LB2) */
	lastRecv: number;
	/** ID of the `$ping` under way; it takes no slot under maxOutbound */
	pingId?: number;
	pingAfterMs: number;
	pingTimeoutMs: number;
	handlerTimeoutMs: number;
	pingTimer?: ReturnType<typeof setInterval>;
	idleTimer?: ReturnType<typeof setInterval>;
	/** Is draining (SPEC 5.2) or going away: no new own calls, closes once nothing is open. */
	draining: boolean;
	drainTimer?: ReturnType<typeof setInterval>;
	/** Reason of the own `$goaway`, once sent (PLANUNG VM11): later CALLs get `421`. */
	goawaySent?: number;
	/** Reason of the other side's `$goaway`, once received: no new own calls here. */
	goawayRecv?: number;
	/** Called once when one side says `$goaway` (for the connection manager, VM13). */
	onGoingAway?: () => void;
	/** The write side is closed (graceful close): nothing more goes out. */
	ended: boolean;
	/** Encoded frames produced in the same tick (bundling, SPEC 5). */
	queue: Uint8Array[];
	flushQueued: boolean;
	sentMessages: number;
	sentFrames: number;
	access?: Access;
	/** peer counted at `access` (accessOpened) */
	counted: boolean;
	/** own tokens by token-ref (hex) */
	own: Map<string, TokenBundle>;
	/** closed mode: peer admitted (8.10) */
	admitted: boolean;
	/** tokens from the HELLO are still loading: CALLs wait (8.7), at most until the deadline */
	helloLoading: boolean;
	/** Settles once the tokens from the remote HELLO are loaded (or failed); e.g. groups (4e.6). */
	helloTokens?: Promise<void>;
	/** CALLs deferred before admission or during helloLoading */
	pending: Array<{ id: number; method: number; args: Value[] }>;
	admitTimer?: ReturnType<typeof setTimeout>;
	/** own outgoing connection after the deadline without admission: CALLs get 403 (8.10) */
	refused?: boolean;
	revocations?: RevocationStore;
	pollTimer?: ReturnType<typeof setInterval>;
	audit?: AuditLog;
	lookup?: Lookup;
	lookupConn?: LookupConn;
	invite?: InviteHook;
	/** running `$invite` calls: the admission deadline rests meanwhile (EL12) */
	invites: number;
	/** end of the admission deadline (ms) and what happens then; for the pause (EL12) */
	admitDeadline?: number;
	admitExpire?: () => void;
	admitRest?: number;
	restTimer?: ReturnType<typeof setTimeout>;
};

/** Starts the call layer on a connection after the HELLO. */
/** The own tokens for a connection to `peer`: `tokensFor` if set, otherwise `tokens` (8.7). */
export function ownTokens(cfg: Pick<RpcConfig, "tokens" | "tokensFor">, peer: PeerId | undefined): TokenBundle[] {
	return cfg.tokensFor && peer ? cfg.tokensFor(peer) : (cfg.tokens ?? []);
}

export function serveRpc(sc: SecureConn, service: Service | undefined, cfg: RpcConfig = {}): RpcConn {
	let setLive!: () => void;
	let setDone!: () => void;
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
		cache: cfg.cache ?? createManifestCache(16),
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
		last: Date.now(),
		lastRecv: Date.now(),
		pingAfterMs: cfg.pingAfterMs ?? DEFAULT_PING_AFTER_MS,
		pingTimeoutMs: cfg.pingTimeoutMs || DEFAULT_PING_TIMEOUT_MS,
		handlerTimeoutMs: cfg.handlerTimeoutMs ?? DEFAULT_HANDLER_TIMEOUT_MS,
		draining: false,
		ended: false,
		queue: [],
		flushQueued: false,
		sentMessages: 0,
		sentFrames: 0,
		access: cfg.access,
		counted: false,
		own: new Map(ownTokens(cfg, sc.remotePeerId).map((b) => [toHex(tokenRef(b.token)), b])),
		admitted: !cfg.access || cfg.access.mode === "open",
		helloLoading: false,
		pending: [],
		revocations: cfg.revocations,
		audit: cfg.audit,
		lookup: cfg.lookup,
		invite: cfg.invite,
		invites: 0,
	};
	if (mayInitiate(sc)) c.setLive();
	if (c.lookup && c.peer) {
		c.lookupConn = { peer: c.peer, ask: (p) => invoke(c, METHOD.lookup, [p]), ready: () => !c.closed && mayInitiate(c.sc) };
		part("lookup").lookupConnOpened(c.lookup, c.lookupConn);
	}
	startAccess(c);
	startRevocationPoll(c);
	void readLoop(c);
	if (c.idleTimeoutMs > 0) {
		c.idleTimer = setInterval(() => {
			if (c.in.size === 0 && c.out.size === 0 && c.notes.size === 0 && Date.now() - c.last >= c.idleTimeoutMs) void goawayRpc(c, GOAWAY.idle);
		}, Math.max(10, c.idleTimeoutMs / 4));
		c.idleTimer.unref?.();
	}
	// Sign of life while calls are open (SPEC 4, LB2); idle connections never ping (0 bytes).
	if (c.pingAfterMs > 0) {
		c.pingTimer = setInterval(() => {
			if (c.pingId === undefined && (c.in.size > 0 || c.out.size > 0) && Date.now() - c.lastRecv >= c.pingAfterMs) void ping(c);
		}, Math.max(5, c.pingAfterMs / 4));
		c.pingTimer.unref?.();
	}
	return c;
}

/**
 * `$ping` without a slot under maxOutbound (64 quiet streams must not hold it up); any
 * answer counts, also an ERROR. No answer within pingTimeoutMs → closed (502 locally).
 */
async function ping(c: RpcConn): Promise<void> {
	let id = c.sc.initiator ? 1 : 0;
	while (c.out.has(id)) id += 2;
	const e: CallEntry = { id, callee: false, st: newCallState(false, KIND.call, id), items: [], sizes: [], held: 0, inDone: false, waiters: [] };
	c.pingId = id;
	c.out.set(id, e);
	sendFrame(c, { type: "call", id, method: METHOD.ping, args: [] });
	const signal = AbortSignal.timeout(c.pingTimeoutMs);
	try {
		await finalOf(c, e, signal);
	} catch (err) {
		if (signal.aborted || isCallError(err, CODE.connectionLost)) return closeRpc(c); // lost: open calls end with 502
	} finally {
		if (c.pingId === id) c.pingId = undefined;
	}
}

/** Own calls that take a slot under maxOutbound (not the `$ping`). */
function slotsUsed(c: RpcConn): number {
	return c.out.size - (c.pingId !== undefined && c.out.has(c.pingId) ? 1 : 0);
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
	flush(c);
	if (c.closed) return;
	c.ended = true;
	c.sc.socket.end(); // Node also ends the write side of a named pipe (local transport, 11.1)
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
	if (c.counted) part("access").accessClosed(c.access!, c.peer!);
	if (c.lookupConn) part("lookup").lookupConnClosed(c.lookup!, c.lookupConn);
	c.pending.length = 0;
	if (c.idleTimer) clearInterval(c.idleTimer);
	if (c.pingTimer) clearInterval(c.pingTimer);
	if (c.drainTimer) clearInterval(c.drainTimer);
	c.sc.socket.destroy();
	for (const e of [...c.out.values(), ...c.in.values()]) stepEntry(c, e, { type: "conn_lost" });
	for (const ac of c.notes) ac.abort();
	for (const w of c.waiters.splice(0)) w();
	c.readWaiter?.();
	c.setDone();
}

/**
 * Estimated size of a value in bytes, roughly as encoded; for the byte budget
 * (SPEC 6.5) the order of magnitude is enough.
 */
export function valueSize(v: Value): number {
	if (v instanceof Uint8Array) return v.length + 3;
	if (typeof v === "string") return utf8Length(v) + 3;
	if (Array.isArray(v)) return v.reduce<number>((n, x) => n + valueSize(x), 3);
	if (v instanceof Map) {
		let n = 3;
		for (const [k, x] of v) n += valueSize(k as Value) + valueSize(x);
		return n;
	}
	if (v !== null && typeof v === "object") return Object.entries(v).reduce<number>((n, [k, x]) => n + utf8Length(k) + 3 + valueSize(x), 3);
	return 9;
}

/** Releases bytes of a call in the budget and wakes the read loop. */
function releaseBytes(c: RpcConn, e: CallEntry, n: number): void {
	const d = Math.min(n, e.held);
	if (d <= 0) return;
	e.held -= d;
	c.buffered -= d;
	if (c.buffered <= c.maxBuffered && c.readWaiter) {
		const w = c.readWaiter;
		c.readWaiter = undefined;
		w();
	}
}

/** Bytes of ITEMs not yet taken on the connection (SPEC 6.5). */
export function bufferedBytes(c: RpcConn): number {
	return c.buffered;
}

/** Open calls in both directions, NOTIFY handlers included. */
export function openCalls(c: RpcConn): number {
	return c.in.size + c.out.size + c.notes.size;
}

/**
 * Drains a connection (SPEC 5.2): it stays open until no calls are open anymore
 * and nothing came or went for `graceMs`; then it closes. The wait time catches
 * calls the other side still sends over this connection before it has switched
 * over itself.
 */
export function drainRpc(c: RpcConn, graceMs = DEFAULT_DRAIN_GRACE_MS, reason: number = GOAWAY.duplicate): void {
	if (c.closed || c.draining) return;
	void goawayRpc(c, reason, { graceMs });
}

/** Reasons of `$goaway` (PLANUNG VM11); unknown ones count like `end`. */
export const GOAWAY = { end: 0, idle: 1, duplicate: 2, limit: 3, direct: 4 } as const;

/** Sends `$goaway` once (NOTIFY to ID 2^20): from now on CALLs of the other side get `421`. */
export function sendGoaway(c: RpcConn, reason: number): void {
	if (c.closed || c.ended || c.goawaySent !== undefined) return;
	const first = c.goawayRecv === undefined;
	c.goawaySent = reason;
	if (first) c.onGoingAway?.();
	const f: Frame = { type: "notify", method: METHOD.goaway, args: [reason] };
	// the responder sends nothing of its own before the initiator is live (B7)
	if (mayInitiate(c.sc)) sendFrame(c, f);
	else void c.live.then(() => sendFrame(c, f));
}

/**
 * Ends a connection cleanly (PLANUNG VM11, VM12): `$goaway`, no new own calls, running ones
 * finish; once nothing is open and the other side has sent its `$goaway` too, or nothing
 * came or went for `graceMs` (a peer without `$goaway`), the graceful close (6.6). With
 * `maxWaitMs` it closes after that time at the latest. Resolves when the connection is closed.
 */
export function goawayRpc(c: RpcConn, reason: number, opts: { graceMs?: number; maxWaitMs?: number } = {}): Promise<void> {
	sendGoaway(c, reason);
	startClosing(c, opts.graceMs ?? DEFAULT_DRAIN_GRACE_MS, opts.maxWaitMs);
	return c.done;
}

/** Watches a connection that goes away and closes it as soon as nothing is open (VM11). */
function startClosing(c: RpcConn, graceMs: number, maxWaitMs?: number): void {
	if (c.closed) return;
	c.draining = true;
	if (c.drainTimer) {
		if (maxWaitMs === undefined) {
			// already watched: after $goaway on both sides with nothing open, at once
			if (openCalls(c) === 0 && c.goawaySent !== undefined && c.goawayRecv !== undefined) void closeRpcGracefully(c);
			return;
		}
		clearInterval(c.drainTimer); // a deadline replaces the watch without one
	}
	const start = Date.now();
	c.last = start;
	const check = (): boolean => {
		const quiet = openCalls(c) === 0 && (c.goawayRecv !== undefined || Date.now() - c.last >= graceMs);
		if (!quiet && !(maxWaitMs !== undefined && Date.now() - start >= maxWaitMs)) return false;
		clearInterval(c.drainTimer);
		void closeRpcGracefully(c);
		return true;
	};
	c.drainTimer = setInterval(() => {
		if (c.closed) return clearInterval(c.drainTimer);
		check();
	}, Math.max(5, Math.min(graceMs, maxWaitMs ?? graceMs) / 4));
	c.drainTimer.unref?.();
	check(); // both sides said $goaway and nothing is open: at once
}

/** The other side goes away (VM11): no new own calls here; close once nothing is open. */
function onGoaway(c: RpcConn, args: Value[]): void {
	if (c.goawayRecv !== undefined) return;
	const r = args[0];
	const first = c.goawaySent === undefined;
	c.goawayRecv = typeof r === "number" ? r : typeof r === "bigint" ? Number(r) : GOAWAY.end;
	if (first) c.onGoingAway?.();
	for (const w of c.waiters.splice(0)) w(); // calls waiting for a slot fail with 421
	startClosing(c, DEFAULT_DRAIN_GRACE_MS);
}

/** Has one side said `$goaway`? Then no new own calls (VM11). */
export function goingAway(c: RpcConn): boolean {
	return c.goawaySent !== undefined || c.goawayRecv !== undefined;
}

/**
 * Applies an event to a call, turns the result into a notice to the application and
 * sends the step's frames.
 */
/** `message`: text of a received ERROR or of the sent one on `fail`. */
function stepEntry(c: RpcConn, e: CallEntry, ev: CallEvent, message?: string): CallStep {
	const [st, r] = stepCall(e.st, ev);
	e.st = st;
	switch (r.app?.type) {
		case "item": {
			const n = valueSize(r.app.value);
			e.items.push(r.app.value);
			e.sizes.push(n);
			e.held += n;
			c.buffered += n;
			break;
		}
		case "result":
			e.final = { value: r.app.value ?? null };
			break;
		case "error":
			e.final = { error: callError(r.app.code, message) };
			break;
		case "cancel":
			e.ac?.abort();
			break;
		case "input_done":
			e.inDone = true;
	}
	if (st.phase === "closed") {
		// What the application can still take now belongs to it, no longer to the connection.
		releaseBytes(c, e, e.held);
		if (e.callee) {
			if (c.in.get(e.id) === e) c.in.delete(e.id); // no longer counts as open (SPEC 6.5)
		} else if (c.out.get(e.id) === e) {
			c.out.delete(e.id); // ID free
			c.waiters.shift()?.();
		}
	}
	for (const f of r.send) sendFrame(c, ev.type === "fail" && message && f.type === "error" ? { ...f, message } : f);
	if (!r.local) for (const w of e.waiters.splice(0)) w();
	return r;
}

/**
 * Queues a frame; everything up to the next run of the event loop goes out bundled via
 * `setImmediate` (SPEC 5). Not `queueMicrotask`: a handler that sends item by item
 * with `await` would otherwise send every item separately (finding 2.8).
 */
function sendFrame(c: RpcConn, f: Frame): void {
	if (c.closed || c.ended) return;
	const b = encodeFrames([f]);
	if (b.length > MAX_PLAINTEXT) return closeRpc(c);
	c.queue.push(b);
	c.last = Date.now();
	if (!c.flushQueued) {
		c.flushQueued = true;
		nextTick(() => flush(c));
	}
}

function flush(c: RpcConn): void {
	c.flushQueued = false;
	const frames = c.queue;
	c.queue = [];
	if (c.closed || frames.length === 0) return;
	try {
		for (const m of bundle(frames)) {
			send(c.sc, padMessage(m, c.sc.level));
			c.sentMessages++;
		}
		c.sentFrames += frames.length;
	} catch {
		closeRpc(c);
	}
}

/** How many Noise messages and frames were sent. */
export function sentStats(c: RpcConn): { messages: number; frames: number } {
	return { messages: c.sentMessages, frames: c.sentFrames };
}

/** Does the ID belong to the own calls? Initiator odd, responder even (SPEC 6.1). */
function ownId(c: RpcConn, id: number): boolean {
	return (id % 2 === 1) === c.sc.initiator;
}

async function readLoop(c: RpcConn): Promise<void> {
	try {
		for (;;) {
			const msg = await recv(c.sc);
			c.setLive(); // lift the send lock (B7)
			c.last = Date.now();
			c.lastRecv = c.last;
			for (const f of decodeFrames(msg))
				if (!handleFrame(c, f)) {
					auditConn(c, "conn", "protocol");
					return;
				}
			// Byte budget (SPEC 6.5): do not read further until the application has taken items.
			// The transport pauses the socket as soon as its own buffer is full.
			while (c.buffered > c.maxBuffered && !c.closed) await new Promise<void>((r) => (c.readWaiter = r));
			if (c.closed) return;
		}
	} catch (e) {
		// End of connection or connection error (SPEC 5.1). Only protocol errors go into the
		// audit log: length 0 or decryption (transport), frames (protocol).
		if (isAlligatorError(e, "connection")) auditConn(c, "conn", "transport");
		// Socket errors of the system (EPIPE, ECONNRESET, also with a string code) are the end of the
		// connection, not a protocol error (as in Go and Rust)
		else if (isAlligatorError(e) && e.code !== "closed" && !("syscall" in e)) auditConn(c, "conn", "protocol");
	} finally {
		closeRpc(c);
	}
}

/** false = connection error. */
function handleFrame(c: RpcConn, f: Frame): boolean {
	let ev: CallEvent;
	switch (f.type) {
		case "call":
			return handleCall(c, f.id, f.method, f.args);
		case "item":
			ev = { type: "recv_item", value: f.value };
			break;
		case "done":
			ev = { type: "recv_done", value: f.result };
			break;
		case "error":
			ev = { type: "recv_error", code: f.code };
			break;
		case "credit":
			ev = { type: "recv_credit", n: f.n };
			break;
		case "notify":
			handleNotify(c, f.method, f.args);
			return true;
		default:
			return true; // PAD: ignore
	}
	const e = ownId(c, f.id) ? c.out.get(f.id) : c.in.get(f.id);
	// Items of the input stream against `input` from $describe (7.2): the first violation ends
	// the call with 400, the handler is cancelled
	if (e && f.type === "item" && e.input !== undefined && callActive(e.st)) {
		const bad = checkSchema(e.input, f.value);
		if (bad) {
			stepEntry(c, e, { type: "fail", code: CODE.badRequest }, schemaMessage(bad, "input"));
			e.ac?.abort();
			return true;
		}
	}
	if (e) stepEntry(c, e, ev, f.type === "error" ? f.message : undefined); // unknown ID: ignore (SPEC 6.2)
	return true;
}

function handleCall(c: RpcConn, id: number, method: number, args: Value[]): boolean {
	if (ownId(c, id) || c.in.has(id) || c.pending.some((p) => p.id === id)) return false; // wrong parity or ID active (SPEC 5.1)
	if (c.goawaySent !== undefined) {
		sendFrame(c, { type: "error", id, code: CODE.goingAway }); // not run: may go elsewhere (VM11)
		return true;
	}
	if (c.in.size + c.notes.size + c.pending.length >= c.maxInbound) {
		sendFrame(c, { type: "error", id, code: CODE.tooMany });
		return true;
	}
	// Closed mode (8.10): until admission only $token and $present; in both modes
	// CALLs wait until the tokens from the HELLO are loaded (8.7).
	// $ping is always answered, also before admission, without rights (SPEC 4, LB2)
	const early = method === METHOD.token || method === METHOD.present || method === METHOD.ping || method === METHOD.invite;
	if (c.refused && !c.admitted && !early) {
		sendFrame(c, { type: "error", id, code: CODE.forbidden });
		return true;
	}
	if ((!c.admitted || c.helloLoading) && !early) {
		c.pending.push({ id, method, args });
		return true;
	}
	let m: ServiceMethod | undefined;
	if (method === METHOD.manifest) m = { name: "$manifest", id: method, handler: () => c.service.manifestBytes };
	else if (method === METHOD.describe) m = { name: "$describe", id: method, handler: () => c.service.describe };
	else if (method === METHOD.token) m = { name: "$token", id: method, handler: (call) => tokenAnswer(c, call.args) };
	else if (method === METHOD.present) m = { name: "$present", id: method, handler: (call) => presentAnswer(c, call.args) };
	else if (method === METHOD.ping) m = { name: "$ping", id: method, handler: () => null };
	else if (method === METHOD.revocations && c.revocations) m = { name: "$revocations", id: method, kind: KIND.output, stream: (call, _in, out) => revocationsAnswer(c, call.args, out) };
	else if (method === METHOD.lookup && c.lookup) m = { name: "$lookup", id: method, handler: (call) => lookupHandler(c, call.args) };
	else if (method === METHOD.invite && c.invite && c.peer && inviteFrom(c) !== undefined) m = { name: "$invite", id: method, handler: (call, signal) => inviteAnswer(c, call.args, signal) };
	else m = c.service.handlers.get(method);
	if (!m) {
		sendFrame(c, { type: "error", id, code: CODE.notFound });
		return true;
	}
	if ((method < FIRST_APP_METHOD_ID && method !== METHOD.token && method !== METHOD.present && method !== METHOD.revocations && method !== METHOD.lookup && method !== METHOD.invite && args.length !== 0) || m.kind === KIND.notify) {
		sendFrame(c, { type: "error", id, code: CODE.badRequest }); // CALL to kind 4: 400 (SPEC 6.2)
		return true;
	}
	if (method >= FIRST_APP_METHOD_ID && !(isLoadName(m.name) ? loadAllowed(c, m) : isFreeName(m.name) || allowed(c, m, args))) {
		auditConn(c, "forbidden", m.name);
		sendFrame(c, { type: "error", id, code: CODE.forbidden }); // SPEC 8.5
		return true;
	}
	// Arguments against the schema from $describe (7.2, 9.3), only after authorization
	const schema = m.describe?.["args"];
	const bad = schema === undefined ? undefined : checkSchema(schema, args);
	if (bad) {
		sendFrame(c, { type: "error", id, code: CODE.badRequest, message: schemaMessage(bad) });
		return true;
	}
	const e: CallEntry = { id, callee: true, st: newCallState(true, m.kind ?? KIND.call, id), items: [], sizes: [], held: 0, inDone: false, waiters: [], ac: new AbortController(), input: m.describe?.["input"] };
	if (c.checkOutput) {
		e.itemSchema = m.describe?.["item"];
		e.resultSchema = m.describe?.["result"];
	}
	// Maximum duration (LB3): timeoutS of the method, otherwise the default of the node for
	// calls; streams may run long (watch, terminal). Blocked sending (LB4): only with
	// timeoutS of the method, since a reader may pause (video, download).
	const own = timeoutOf(m);
	const limit = own ?? c.handlerTimeoutMs;
	e.sendTimeoutMs = own ?? 0;
	c.in.set(id, e);
	if (limit > 0 && (own !== undefined || !m.stream)) {
		const t = setTimeout(() => {
			stepEntry(c, e, { type: "fail", code: CODE.timeout }); // too long: ERROR 504 (SPEC 4)
			e.ac!.abort();
		}, limit);
		t.unref?.();
		e.ac!.signal.addEventListener("abort", () => clearTimeout(t), { once: true });
		void runHandler(c, e, m, { peer: c.peer, method: m.name, args, conn: c }).finally(() => clearTimeout(t));
	} else void runHandler(c, e, m, { peer: c.peer, method: m.name, args, conn: c });
	return true;
}

/** `timeoutS` from the description of a method in ms (SPEC 4, 7.2); 0 = none; undefined = not given. */
function timeoutOf(m: ServiceMethod): number | undefined {
	const t = m.describe?.["timeoutS"];
	return typeof t === "number" || typeof t === "bigint" ? Number(t) * 1000 : undefined;
}

async function runHandler(c: RpcConn, e: CallEntry, m: ServiceMethod, call: Call): Promise<void> {
	const signal = e.ac!.signal;
	let result: Value | undefined;
	let error: unknown;
	try {
		if (m.stream) {
			const s: Stream = { conn: c, entry: e };
			const input = (m.kind ?? KIND.call) & KIND.input ? items(s, signal) : noItems();
			result = await m.stream(call, input, (v) => streamSend(s, v, signal), signal);
		} else {
			result = await m.handler!(call, signal);
		}
	} catch (err) {
		error = err;
	}
	if (e.outFault) error = e.outFault; // an item was wrong: the call ends with 500
	else if (error === undefined && e.resultSchema !== undefined) {
		const bad = checkSchema(e.resultSchema, result ?? null);
		if (bad) error = alligatorError("schema", schemaMessage(bad, "result"));
	}
	if (error === undefined) {
		try {
			const b = encodeFrames([{ type: "done", id: e.id, result: result ?? null }]);
			if (b.length <= MAX_PLAINTEXT) {
				stepEntry(c, e, { type: "finish", value: result ?? null }); // after cancellation: discarded
				return;
			}
		} catch {
			// not encodable → 500
		}
		error = new Error("result not encodable");
	}
	let code: number = CODE.internal; // no details to the outside (9.3)
	let message: string | undefined;
	if (isCallError(error) && sendableCode(error.callCode)) {
		code = error.callCode;
		message = error.callMessage ? truncateUtf8(error.callMessage, MESSAGE_MAX) : undefined;
	} else if (callActive(e.st)) {
		reportHandlerError(c, m.name, error); // only goes out as 500
	}
	stepEntry(c, e, { type: "fail", code }, message); // after cancellation: discarded
}

/**
 * Starts the handler of a method with kind 4. Everything else is silently discarded:
 * unknown method, kind ≠ 4, above the limit of open calls (SPEC 6.2, 6.5).
 */
function handleNotify(c: RpcConn, method: number, args: Value[]): void {
	if (method === METHOD.goaway) return onGoaway(c, args); // protocol: always, also before admission
	if (c.goawaySent !== undefined) return; // after the own $goaway nothing more runs (VM11)
	const m = c.service.handlers.get(method);
	if (!m?.handler || m.kind !== KIND.notify || c.in.size + c.notes.size >= c.maxInbound) return;
	if (!c.admitted) return; // before admission: silently discard (8.10)
	// node.nat.* without a right also as NOTIFY (13.2, 13.4; finding in 4b.6)
	if (!isFreeName(m.name) && !allowed(c, m, args)) {
		auditConn(c, "forbidden", m.name); // silently discard, but log (8.5, 9.3)
		return;
	}
	const schema = m.describe?.["args"];
	if (schema !== undefined && checkSchema(schema, args)) return; // wrong arguments: silently discard (6.2, 9.3)
	const ac = new AbortController();
	c.notes.add(ac);
	const limit = timeoutOf(m) ?? c.handlerTimeoutMs;
	// too long (SPEC 4): cancelled, only the hook hears of it; the slot is free again
	const t =
		limit > 0
			? setTimeout(() => {
					reportHandlerError(c, m.name, callError(CODE.timeout));
					ac.abort();
					c.notes.delete(ac);
				}, limit)
			: undefined;
	t?.unref?.();
	void (async () => {
		try {
			await m.handler!({ peer: c.peer, method: m.name, args, conn: c }, ac.signal);
		} catch (err) {
			if (!ac.signal.aborted) reportHandlerError(c, m.name, err); // never send (SPEC 6.2)
		} finally {
			clearTimeout(t);
			c.notes.delete(ac);
		}
	})();
}

/** Calls `onHandlerError`; an error in the hook itself is swallowed. */
function reportHandlerError(c: RpcConn, method: string, error: unknown): void {
	try {
		c.onHandlerError?.(method, error);
	} catch {
		// the hook must not disturb the connection
	}
}

/** Waits until the responder may send (B7). */
async function waitLive(c: RpcConn, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) throw abortReason(signal);
	if (mayInitiate(c.sc) || c.closed) return;
	let onAbort: (() => void) | undefined;
	const stopped = new Promise<void>((resolve) => {
		onAbort = resolve;
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	await Promise.race([c.live, c.done, stopped]);
	if (onAbort) signal?.removeEventListener("abort", onAbort);
	if (signal?.aborted) throw abortReason(signal);
}

/** Sends a NOTIFY to a method with kind 4: no answer, no ID (SPEC 6). */
export async function notifyId(c: RpcConn, method: number, args: Value[] = [], signal?: AbortSignal): Promise<void> {
	if (encodeFrames([{ type: "notify", method, args }]).length > MAX_PLAINTEXT) throw alligatorError("value", "NOTIFY larger than 65519 bytes");
	await waitLive(c, signal);
	if (c.closed) throw callError(CODE.connectionLost);
	if (goingAway(c)) throw callError(CODE.goingAway, "connection going away");
	sendFrame(c, { type: "notify", method, args });
}

/** Sends a NOTIFY by the method's name. */
export async function notifyName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<void> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	if (m.kind !== KIND.notify) throw callError(CODE.badRequest, "method is not a notify");
	return notifyId(c, m.id, args, signal);
}

/** Waits for the next change of a call or the cancellation via `signal`. */
function changed(e: CallEntry, signal: AbortSignal | undefined): Promise<boolean> {
	return new Promise((resolve) => {
		const onAbort = () => {
			const i = e.waiters.indexOf(wake);
			if (i >= 0) e.waiters.splice(i, 1);
			resolve(false);
		};
		const wake = () => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		};
		if (signal?.aborted) return resolve(false);
		e.waiters.push(wake);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

const abortReason = (signal?: AbortSignal) => signal?.reason ?? alligatorError("aborted", "aborted");

/**
 * Assigns an ID and sends CALL. The responder first waits until the send lock is
 * lifted (B7); at most maxOutbound own calls are open (SPEC 6.5).
 */
async function openCall(c: RpcConn, method: number, kind: number, args: Value[], signal?: AbortSignal): Promise<CallEntry> {
	const aborted = () => abortReason(signal);
	await waitLive(c, signal);
	if (encodeFrames([{ type: "call", id: Number.MAX_SAFE_INTEGER, method, args }]).length > MAX_PLAINTEXT) throw alligatorError("value", "call larger than 65519 bytes");
	while (slotsUsed(c) >= c.maxOutbound && !c.closed && !goingAway(c)) await waitSlot(c, signal, aborted);
	if (c.closed) throw callError(CODE.connectionLost);
	if (goingAway(c)) throw callError(CODE.goingAway, "connection going away"); // not sent (VM11)
	let id = c.sc.initiator ? 1 : 0;
	while (c.out.has(id)) id += 2; // smallest free ID (SPEC 6.1)
	const e: CallEntry = { id, callee: false, st: newCallState(false, kind, id), items: [], sizes: [], held: 0, inDone: false, waiters: [] };
	c.out.set(id, e);
	sendFrame(c, { type: "call", id, method, args });
	return e;
}

/** Result of an own call; on cancellation via `signal`, ERROR 499 goes out. */
async function finalOf(c: RpcConn, e: CallEntry, signal?: AbortSignal): Promise<Value> {
	for (;;) {
		if (e.final) {
			if (e.final.error) throw e.final.error;
			return e.final.value ?? null;
		}
		if (!callActive(e.st)) throw abortReason(signal);
		if (!(await changed(e, signal))) {
			stepEntry(c, e, { type: "cancel" });
			if (!e.final) throw abortReason(signal);
		}
	}
}

/**
 * Calls a method with kind 0 by its ID. The responder first waits until the
 * send lock is lifted (B7). On cancellation via `signal`, ERROR 499 is sent.
 */
export async function invoke(c: RpcConn, method: number, args: Value[] = [], signal?: AbortSignal): Promise<Value> {
	return finalOf(c, await openCall(c, method, KIND.call, args, signal), signal);
}

/** Calls a method with kind 1 to 3 by its ID. */
export async function openStream(c: RpcConn, method: number, kind: number, args: Value[] = [], signal?: AbortSignal): Promise<Stream> {
	if (kind < KIND.input || kind > KIND.duplex) throw alligatorError("invalid", `kind ${kind} is not a stream`);
	return { conn: c, entry: await openCall(c, method, kind, args, signal) };
}

/** Calls a method with a stream by its name. */
export async function openStreamName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<Stream> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	return openStream(c, m.id, m.kind, args, signal);
}

/** Error when an action is no longer possible: the call's error, otherwise "closed". */
function endError(e: CallEntry): Error {
	if (e.final?.error) return e.final.error;
	if (e.callee && !callActive(e.st)) return alligatorError("aborted", "aborted");
	return alligatorError("closed", "stream closed");
}

/** Cancellation via `signal`: the caller sends ERROR 499, the callee just ends. */
function abortStream(s: Stream, signal?: AbortSignal): Error {
	if (!s.entry.callee) stepEntry(s.conn, s.entry, { type: "cancel" });
	return abortReason(signal);
}

/** Sends an ITEM. Without credit it waits until the remote side sends CREDIT (SPEC 6.3). */
export async function streamSend(s: Stream, value: Value, signal?: AbortSignal): Promise<void> {
	const e = s.entry;
	if (e.outFault) throw e.outFault;
	if (e.callee && e.itemSchema !== undefined) {
		const bad = checkSchema(e.itemSchema, value);
		if (bad) throw (e.outFault = alligatorError("schema", schemaMessage(bad, "item")));
	}
	if (encodeFrames([{ type: "item", id: s.entry.id, value }]).length > MAX_PLAINTEXT) throw alligatorError("value", "item larger than 65519 bytes");
	// callee: waiting for credits longer than the maximum duration ends the call (LB4)
	const until = e.callee && e.sendTimeoutMs ? Date.now() + e.sendTimeoutMs : undefined;
	for (;;) {
		if (signal?.aborted) throw abortStream(s, signal);
		const r = stepEntry(s.conn, s.entry, { type: "send_item", value });
		if (!r.local) return;
		if (r.local === "invalid") throw endError(s.entry);
		if (until === undefined) {
			if (!(await changed(s.entry, signal))) throw abortStream(s, signal);
			continue;
		}
		const expire = AbortSignal.timeout(Math.max(0, until - Date.now()));
		const both = signal ? AbortSignal.any([signal, expire]) : expire;
		if (!(await changed(s.entry, both))) {
			if (signal?.aborted) throw abortStream(s, signal);
			stepEntry(s.conn, e, { type: "fail", code: CODE.timeout });
			throw callError(CODE.timeout);
		}
	}
}

/** Closes the input with DONE (only callers with the input bit). */
export function streamCloseSend(s: Stream): void {
	if (stepEntry(s.conn, s.entry, { type: "send_done" }).local) throw endError(s.entry);
}

/**
 * Returns the next ITEM or `{ done: true }` at the end (the result is returned by
 * `streamResult`); after an error it throws the call's error. Every ITEM taken
 * counts as processed; after 8, CREDIT goes out.
 */
export async function streamRecv(s: Stream, signal?: AbortSignal): Promise<{ done: false; value: Value } | { done: true }> {
	const e = s.entry;
	for (;;) {
		if (signal?.aborted) throw abortStream(s, signal); // even if items are still in the buffer
		if (e.outFault) throw e.outFault;
		if (e.items.length > 0) {
			const value = e.items.shift()!;
			releaseBytes(s.conn, e, e.sizes.shift()!);
			stepEntry(s.conn, e, { type: "consumed" });
			if (!e.callee && e.itemSchema !== undefined) {
				const bad = checkSchema(e.itemSchema, value);
				if (bad) {
					e.outFault = alligatorError("schema", schemaMessage(bad, "item"));
					stepEntry(s.conn, e, { type: "cancel" }); // do not trust the rest (9.3)
					throw e.outFault;
				}
			}
			return { done: false, value };
		}
		if (e.callee ? e.inDone : e.final && !e.final.error) return { done: true };
		if (!callActive(e.st)) throw endError(e);
		if (!(await changed(e, signal))) throw abortStream(s, signal);
	}
}

/** Waits for the result of an own call; ITEMs not taken are discarded. */
export async function streamResult(s: Stream, signal?: AbortSignal): Promise<Value> {
	const e = s.entry;
	if (e.callee) throw alligatorError("invalid", "only for own calls");
	if (e.outFault) throw e.outFault;
	let v: Value;
	try {
		v = await finalOf(s.conn, e, signal);
	} catch (err) {
		throw e.outFault ?? err; // canceled because of a wrong item: report that
	}
	if (e.outFault) throw e.outFault;
	return checkResult(e.resultSchema, v);
}

/** Caller with `validate`: the result against `result` (9.3); throws `schema` with the place. */
export function checkResult(schema: Value | undefined, v: Value): Value {
	const bad = schema === undefined ? undefined : checkSchema(schema, v);
	if (bad) throw alligatorError("schema", schemaMessage(bad, "result"));
	return v;
}

/** Caller with `validate`: check the items and the result of this stream (9.3). */
export function validateStream(s: Stream, d: Value | undefined): void {
	if (!isDescription(d)) return;
	s.entry.itemSchema = d["item"];
	s.entry.resultSchema = d["result"];
}

function isDescription(d: Value | undefined): d is { [k: string]: Value } {
	return typeof d === "object" && d !== null && !Array.isArray(d) && !(d instanceof Uint8Array) && !(d instanceof Map);
}

/** One schema from a description (`args`, `item`, `input`, `result`; 7.2). */
export function describedSchema(d: Value | undefined, key: string): Value | undefined {
	return isDescription(d) ? d[key] : undefined;
}

/** Cancels an own call (ERROR 499, SPEC 6.2). */
export function streamCancel(s: Stream): void {
	if (!s.entry.callee) stepEntry(s.conn, s.entry, { type: "cancel" });
}

/** Has the call ended (result or error there, or completed on the callee's side)? */
export function streamEnded(s: Stream): boolean {
	return s.entry.final !== undefined || !callActive(s.entry.st);
}

/** Reads the items of a stream to the end; `break` cancels an own call. */
export async function* items(s: Stream, signal?: AbortSignal): AsyncGenerator<Value, void, undefined> {
	let ended = false;
	try {
		for (;;) {
			const r = await streamRecv(s, signal);
			if (r.done) {
				ended = true;
				return;
			}
			yield r.value;
		}
	} finally {
		if (!ended && !streamEnded(s)) streamCancel(s); // only own calls; no effect on the callee
	}
}

/** Input without items (handler with kind 2). */
async function* noItems(): AsyncGenerator<Value, void, undefined> {}

/** Unread ITEMs of a stream (for tests: the buffer stays within the credit window). */
export function streamBuffered(s: Stream): number {
	return s.entry.items.length;
}

/** Manifest of the remote side: from the cache or via `$manifest`, checked against the hash from the HELLO. */
export async function remoteManifest(c: RpcConn, signal?: AbortSignal): Promise<Method[]> {
	const hash = c.sc.remoteHello!.manifestHash ?? EMPTY_MANIFEST_HASH;
	const peer = c.peer ?? new Uint8Array(0);
	const cached = cacheGet(c.cache, peer, hash);
	if (cached) return cached;
	const res = await invoke(c, METHOD.manifest, [], signal);
	let ms: Method[];
	try {
		ms = verifyManifest(res, hash);
	} catch (e) {
		closeRpc(c); // wrong manifest: the remote side misbehaves
		throw e;
	}
	cachePut(c.cache, peer, hash, ms);
	return ms;
}

/** Calls a method by its name (loads the manifest if needed). */
export async function invokeName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<Value> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	if (m.kind !== KIND.call) throw callError(CODE.badRequest, "method is not a simple call");
	return invoke(c, m.id, args, signal);
}

/** Calls `$describe` of the remote side. */
export function describe(c: RpcConn, signal?: AbortSignal): Promise<Value> {
	return invoke(c, METHOD.describe, [], signal);
}

const described = new WeakMap<RpcConn, Promise<Value>>();

/**
 * Description of one method of the remote side, from `$describe` once per connection
 * (the remote service does not change while it is connected). `undefined` without one.
 */
export async function remoteDescription(c: RpcConn, name: string, signal?: AbortSignal): Promise<Value | undefined> {
	let p = described.get(c);
	if (!p) {
		p = describe(c, signal);
		described.set(c, p);
		p.catch(() => described.delete(c)); // try again next time
	}
	const all = await p;
	return isDescription(all) ? all[name] : undefined;
}

/** Same canonical encoding? Helper function for tests. */
export function sameValue(a: Value, b: Value): boolean {
	const x = encodeValue(a);
	const y = encodeValue(b);
	return x.length === y.length && x.every((v, i) => v === y[i]);
}

function waitSlot(c: RpcConn, signal: AbortSignal | undefined, aborted: () => unknown): Promise<void> {
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			const i = c.waiters.indexOf(wake);
			if (i >= 0) c.waiters.splice(i, 1);
			reject(aborted());
		};
		const wake = () => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		};
		if (signal?.aborted) return reject(aborted()); // already cancelled before
		c.waiters.push(wake);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

const utf8 = new TextEncoder();

/** Truncates a text to at most max bytes of UTF-8, at a character boundary (SPEC 6.4). */
export function truncateUtf8(s: string, max: number): string {
	if (utf8.encode(s).length <= max) return s;
	let out = "";
	let n = 0;
	for (const ch of s) {
		const len = utf8.encode(ch).length;
		if (n + len > max) break;
		out += ch;
		n += len;
	}
	return out;
}

// ---- Access (SPEC 8.5, 8.7, 8.10) ----

/** May the peer call this application method? Without access: yes. */
function allowed(c: RpcConn, m: ServiceMethod, args: Value[]): boolean {
	if (!c.access) return true;
	if (!c.peer) return false;
	return part("access").authorize(c.access.authorizer, { peer: c.peer, method: m.name, kind: m.kind ?? KIND.call, args, now: new Date() }).allow;
}

const isLoadName = (name: string) => name === "node.load.get" || name === "node.load.watch";
/** node.nat.* is open to every admitted peer (13.2); same test as isNatMethod in nat.ts. */
const isNatName = (name: string) => name === "node.nat.observed" || name === "node.nat.dialback" || name === "node.nat.punch" || name === "node.nat.sync";
/**
 * Open to every admitted peer, the method checks the caller itself: node.nat.* (13.2),
 * node.invite.renew (EL17), node.devices.revoke/lost and node.invite.gone (EL24, EL25).
 */
const FREE_NAMES = new Set(["node.invite.renew", "node.devices.revoke", "node.devices.lost", "node.invite.gone"]);
const isFreeName = (name: string) => isNatName(name) || FREE_NAMES.has(name);

/**
 * May the peer call `node.load.*` (13.5, PLANUNG L10)? With its own right, or when it may call at
 * least one application method of the node (not `admin.*`, not `node.*`), checked with empty
 * arguments.
 */
function loadAllowed(c: RpcConn, m: ServiceMethod): boolean {
	if (allowed(c, m, [])) return true;
	for (const h of c.service.handlers.values()) {
		if (h.id < FIRST_APP_METHOD_ID || h.name.startsWith("admin.") || h.name.startsWith("node.")) continue;
		if (allowed(c, h, [])) return true;
	}
	return false;
}

/** Counts the peer, loads the tokens from the HELLO and starts the admission deadline. */
function startAccess(c: RpcConn): void {
	const a = c.access;
	if (!a) return;
	if (!c.peer) {
		closeRpc(c);
		return;
	}
	part("access").accessOpened(a, c.peer);
	c.counted = true;
	const refs = c.sc.remoteHello?.tokenRefs ?? [];
	c.helloLoading = refs.length > 0;
	if (!c.admitted) {
		c.admitExpire = () => {
			c.helloLoading = false;
			if (admissible(a, c.peer!)) return admit(c);
			if (c.sc.initiator) return refuse(c); // own connection: stays open, CALLs get 403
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
	c.helloTokens = loadTokens(c, refs).then(() => {
		c.helloLoading = false;
		if (admissible(a, c.peer!)) admit(c);
		if (c.admitted) {
			if (c.admitTimer) clearTimeout(c.admitTimer);
			flushPending(c);
		}
	});
}

/**
 * Own outgoing connection after the deadline without admission (8.10): it stays open,
 * deferred and later CALLs of the peer get 403 until it presents a token.
 */
function refuse(c: RpcConn): void {
	if (c.admitted || c.closed) return;
	c.refused = true;
	const pending = c.pending;
	c.pending = [];
	for (const p of pending) sendFrame(c, { type: "error", id: p.id, code: CODE.forbidden });
}

/** Admit: process deferred CALLs now. */
function admit(c: RpcConn): void {
	if (c.admitted || c.closed) return;
	c.admitted = true;
	if (c.admitTimer) clearTimeout(c.admitTimer);
	if (c.restTimer) clearTimeout(c.restTimer);
	flushPending(c);
}

/**
 * Admits the peer of `c` if the authorizer has a token of it, e.g. one the node added
 * itself (counter-token of an invitation, PLANUNG IC4); otherwise nothing changes.
 */
export function admitIfTokens(c: RpcConn): void {
	if (c.access && c.peer && admissible(c.access, c.peer)) admit(c);
}

/**
 * Admitted (8.10): with a token, or as a known peer of the invitations (PLANUNG IG9: the
 * inviting node and its own devices, own devices), then without rights.
 */
function admissible(a: Access, peer: Uint8Array): boolean {
	return part("access").peerTokenCount(a.authorizer, peer) > 0 || (a.known?.has(toHex(peer)) ?? false);
}

/** Longest rest of the admission deadline during `$invite` (EL12, confirmation by a human). */
export const INVITE_REST_MS = 120_000;

/** The admission deadline rests while `$invite` runs (EL12), at most INVITE_REST_MS. */
function restAdmission(c: RpcConn): void {
	if (c.invites++ > 0 || c.admitted || !c.admitExpire || c.admitDeadline === undefined) return;
	if (c.admitTimer) clearTimeout(c.admitTimer);
	c.admitRest = Math.max(0, c.admitDeadline - Date.now());
	c.restTimer = setTimeout(() => resumeAdmission(c), INVITE_REST_MS);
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

/** `$invite` (ID 7, PLANUNG EL9–EL12): redeem; the token counts as presented. */
async function inviteAnswer(c: RpcConn, args: Value[], signal?: AbortSignal): Promise<Value> {
	restAdmission(c);
	try {
		const r = await c.invite!({ peer: c.peer!, from: inviteFrom(c)!, args, signal });
		const a = c.access;
		if (a && !c.closed) {
			const res = part("access").addToken(a.authorizer, c.peer!, r.bundle);
			if (res === "ok") part("access").storePut(a.store, r.bundle);
			if (admissible(a, c.peer!)) admit(c);
		}
		return r.value;
	} finally {
		if (--c.invites === 0 && !c.admitted) resumeAdmission(c);
	}
}

/** Process deferred CALLs as soon as the peer is admitted and the HELLO tokens are there. */
function flushPending(c: RpcConn): void {
	if (c.closed || !c.admitted || c.helloLoading) return;
	for (const p of c.pending.splice(0)) {
		if (!handleCall(c, p.id, p.method, p.args)) {
			closeRpc(c);
			return;
		}
	}
}

/**
 * Loads tokens for the refs: from the store or with `$token` from the peer (hash checked,
 * 8.7), then `addToken`. At most `tokensPerPeer` refs; errors of single tokens do not count.
 */
async function loadTokens(c: RpcConn, refs: Uint8Array[]): Promise<void> {
	const a = c.access!;
	await Promise.all(
		refs.slice(0, a.authorizer.limits.tokensPerPeer).map(async (ref) => {
			if (!(ref instanceof Uint8Array) || ref.length !== 16) return;
			let b = part("access").storeGet(a.store, ref);
			let fetched = false;
			if (!b) {
				try {
					b = bundleFromValue(await invoke(c, METHOD.token, [ref]));
					fetched = true;
				} catch {
					return;
				}
			}
			if (c.closed) return;
			if (!b || !equalBytes(tokenRef(b.token), ref)) return void auditConn(c, "token", "hash");
			const res = part("access").addToken(a.authorizer, c.peer!, b);
			if (res === "ok" && fetched) part("access").storePut(a.store, b);
			else if (res !== "ok" && res !== "duplicate") auditConn(c, "token", res);
			if (res === "ok" && b.rootPqKey) learnPqKeys(c);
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
	const ids = part("revocations").learnRootPqKeys(s, (id) => part("access").rootPqKeyOf(az, id));
	if (ids.length > 0) part("access").revoke(az, ids);
}

/** `$token(token-ref)`: deliver an own token (7.1). */
function tokenAnswer(c: RpcConn, args: Value[]): Value {
	const ref = args[0];
	if (args.length !== 1 || !(ref instanceof Uint8Array) || ref.length !== 16) throw callError(CODE.badRequest, "token-ref expected");
	const b = c.own.get(toHex(ref));
	if (!b) throw callError(CODE.notFound);
	return bundleValue(b);
}

/** `$present([* token-ref])`: present tokens later; answers once they are loaded (7.1). */
async function presentAnswer(c: RpcConn, args: Value[]): Promise<Value> {
	const refs = args[0];
	if (args.length !== 1 || !Array.isArray(refs) || !refs.every((r) => r instanceof Uint8Array && r.length === 16)) throw callError(CODE.badRequest, "list of token-refs expected");
	if (!c.access || !c.peer) return null;
	await loadTokens(c, refs as Uint8Array[]);
	if (admissible(c.access, c.peer)) admit(c);
	return null;
}

/**
 * `$lookup([peer-id])` (SPEC 7.1): every admitted peer gets the own record;
 * other records only with the `$lookup` right, otherwise 403 (like application methods, 8.5).
 */
async function lookupHandler(c: RpcConn, args: Value[]): Promise<Value> {
	const l = c.lookup!;
	const peer = part("lookup").lookupArgs(args);
	if (!peer) throw callError(CODE.badRequest, "args[0]: peer ID expected");
	const self = equalBytes(peer, l.identity.peerId);
	if (!self && !allowed(c, { name: "$lookup", id: METHOD.lookup, handler: () => null }, args)) {
		auditConn(c, "forbidden", "$lookup");
		throw callError(CODE.forbidden);
	}
	return part("lookup").lookupAnswer(l, peer, true);
}

/** Asks the peer for the record of a peer ID (`$lookup`, 7.1); result unchecked. */
export async function lookupPeer(c: RpcConn, peer: PeerId, signal?: AbortSignal): Promise<Uint8Array[]> {
	const r = await invoke(c, METHOD.lookup, [peer], signal);
	if (!Array.isArray(r) || !r.every((x) => x instanceof Uint8Array)) throw callError(CODE.badRequest, "$lookup: list of records expected");
	return r as Uint8Array[];
}

/** Presents own tokens later (`$present`); the remote side fetches them with `$token`. */
export async function presentTokens(c: RpcConn, bundles: TokenBundle[], signal?: AbortSignal): Promise<void> {
	for (const b of bundles) c.own.set(toHex(tokenRef(b.token)), b);
	await invoke(c, METHOD.present, [bundles.map((b) => tokenRef(b.token))], signal);
}

// ---- Revocation (SPEC 8.8) ----

/** At most this many entries are accepted per poll; the rest comes with the next one. */
export const MAX_REVOCATIONS_PER_POLL = 10_000;

/** `$revocations(root-id, since)`: entries with `seq > since` as items, result the highest `seq` (`null`: root unknown). */
async function revocationsAnswer(c: RpcConn, args: Value[], out: (v: Value) => Promise<void>): Promise<Value> {
	const [rootId, since] = args;
	if (args.length !== 2 || !(rootId instanceof Uint8Array) || typeof since !== "number" || !Number.isSafeInteger(since) || since < 0) throw callError(CODE.badRequest, "[root-id, since] expected");
	const r = part("revocations").revocationsSince(c.revocations!, rootId, since);
	for (const e of r.entries) await out(e);
	return r.maxSeq;
}

/** Polls the remote side regularly: at start and then so that each root waits at most `pollMs`. */
function startRevocationPoll(c: RpcConn): void {
	const s = c.revocations;
	if (!s) return;
	void pollRevocations(c);
	c.pollTimer = setInterval(() => void pollRevocations(c), Math.max(50, Math.min(60_000, s.pollMs / 4)));
	c.pollTimer.unref?.();
}

/**
 * Polls the remote side for new revocations, for every root whose last poll
 * (across all connections) is at least `pollMs` ago, or immediately with `force`. New
 * entries go into the store and into the authorizer. Returns the number of new entries.
 */
export async function pollRevocations(c: RpcConn, force = false): Promise<number> {
	const s = c.revocations;
	if (!s || c.closed) return 0;
	// Also forget deleted entries (past `until`) in the authorizer (8.8)
	const rv = part("revocations");
	const before = new Map(rv.revokedIds(s).map((id) => [toHex(id), id]));
	rv.pruneRevocations(s);
	for (const id of rv.revokedIds(s)) before.delete(toHex(id));
	if (c.access && before.size) part("access").forgetRevoked(c.access.authorizer, [...before.values()]);
	const added: Uint8Array[] = [];
	if (c.access) {
		const az = c.access.authorizer;
		added.push(...rv.learnRootPqKeys(s, (id) => part("access").rootPqKeyOf(az, id)));
	}
	for (const root of s.roots.values()) {
		const now = Date.now();
		if (root.polling || (!force && now - root.lastPoll < s.pollMs)) continue;
		root.polling = true;
		const prev = root.lastPoll;
		root.lastPoll = now;
		try {
			// from the highest gapless seq, so that a gap is filled next time
			const st = await openStream(c, METHOD.revocations, KIND.output, [root.rootId, root.gapless]);
			let n = 0;
			for await (const v of items(st)) {
				if (++n > MAX_REVOCATIONS_PER_POLL) {
					streamCancel(st);
					break;
				}
				if (!(v instanceof Uint8Array)) continue;
				const r = rv.addRevocation(s, v);
				if (r.result === "ok") added.push(r.revocation!.revocationId);
			}
			// Root unknown (null) or error: another connection may try right away.
			// 404: the remote side does not offer $revocations; counts as a poll.
			if (n <= MAX_REVOCATIONS_PER_POLL && (await streamResult(st)) === null) root.lastPoll = prev;
		} catch (e) {
			if (!isCallError(e, CODE.notFound)) root.lastPoll = prev;
		} finally {
			root.polling = false;
		}
	}
	if (added.length > 0 && c.access) part("access").revoke(c.access.authorizer, added);
	return added.length;
}

/**
 * Entry in the audit log (9.3) with the peer ID of this connection. The IP address only for
 * connection events (`conn`, `rejected`), not for calls and tokens.
 */
function auditConn(c: RpcConn, kind: "forbidden" | "token" | "conn" | "rejected", detail: string): void {
	if (!c.audit) return;
	const ip = kind === "conn" || kind === "rejected" ? c.sc.socket.remoteAddress : undefined;
	part("audit").audit(c.audit, kind, { peer: c.peer, ip, detail });
}
