/**
 * Aufrufe (SPEC 6, Anhang E): kind 0 und Streams mit Credits. Der Zustand jedes Aufrufs
 * kommt aus callstate.ts; NOTIFY hat keinen Zustand. Eine Verbindung ist ein einfaches
 * Zustandsobjekt; alles andere sind Funktionen.
 */
import { checkSchema, describeFault, schemaMessage } from "./schema.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { encodeValue, type Value } from "./cbor.ts";
import { isWireError, wireError, type WireError } from "./errors.ts";
import type { PeerId } from "./identity.ts";
import { EMPTY_MANIFEST_HASH } from "./hello.ts";
import { cacheGet, cachePut, createManifestCache, decodeManifest, encodeManifest, findMethod, FIRST_APP_METHOD_ID, KIND, manifestHash, METHOD, verifyManifest, type ManifestCache, type Method } from "./manifest.ts";
import { bundle, padMessage } from "./bundle.ts";
import { MAX_PLAINTEXT, mayInitiate, recv, send, type SecureConn } from "./transport.ts";
import { callActive, CODE, newCallState, sendableCode, stepCall, type CallEvent, type CallState, type CallStep } from "./callstate.ts";
import { addToken, authorize, peerTokenCount, type TokenBundle, tokenRef } from "./authorizer.ts";
import { accessClosed, accessOpened, bundleFromValue, bundleValue, storeGet, storePut, type Access } from "./access.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { addRevocation, learnRootPqKeys, pruneRevocations, revocationsSince, revokedIds, type RevocationStore } from "./revocations.ts";
import { forgetRevoked, revoke, rootPqKeyOf } from "./authorizer.ts";
import { audit, type AuditLog } from "./audit.ts";
import { lookupAnswer, lookupArgs, lookupConnClosed, lookupConnOpened, type Lookup, type LookupConn } from "./lookup.ts";

export { CODE, FIRST_APP_ERROR_CODE, receivedCode, sendableCode } from "./callstate.ts";

export const DEFAULT_MAX_INBOUND = 64;
export const DEFAULT_MAX_OUTBOUND = 64;
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
/** Byte-Budget pro Verbindung für nicht abgeholte ITEMs (SPEC 6.5, 9.2). */
export const DEFAULT_MAX_BUFFERED = 8 * 1024 * 1024;
/** Wartezeit, bevor eine abgebaute Verbindung ohne offene Aufrufe schließt (SPEC 5.2). */
export const DEFAULT_DRAIN_GRACE_MS = 2_000;
const MESSAGE_MAX = 1024;

/** Ergebnis eines Aufrufs, der mit ERROR endet. Handler werfen ihn für einen bestimmten Code. */
export type CallError = WireError & { callCode: number; callMessage?: string };

export function callError(callCode: number, callMessage?: string): CallError {
	return Object.assign(wireError("call", callMessage ? `Aufruf mit ${callCode} beendet: ${callMessage}` : `Aufruf mit ${callCode} beendet`), { callCode, callMessage });
}

export function isCallError(e: unknown, callCode?: number): e is CallError {
	return e instanceof Error && typeof (e as CallError).callCode === "number" && (callCode === undefined || (e as CallError).callCode === callCode);
}

/** Ein eingehender Aufruf für den Handler. */
export type Call = { peer: PeerId | undefined; method: string; args: Value[]; conn: RpcConn };
/** Handler für kind 0; `signal` endet bei Abbruch oder Verbindungsende. */
export type Handler = (call: Call, signal: AbortSignal) => Value | Promise<Value>;
/**
 * Handler für kind 1 bis 3 (SPEC 6): `input` liefert die Eingabe bis zu ihrem DONE (bei
 * kind 2 leer), `output` sendet ein Item und wartet ohne Credit (bei kind 1 Fehler); der
 * Rückgabewert ist das Ergebnis.
 */
export type StreamHandler = (call: Call, input: AsyncIterable<Value>, output: (value: Value) => Promise<void>, signal: AbortSignal) => Value | Promise<Value>;
export type ServiceMethod = { name: string; id: number; kind?: number; handler?: Handler; stream?: StreamHandler; describe?: { [key: string]: Value } };

/** Was ein Knoten anbietet: Manifest, Handler und Beschreibungen. */
export type Service = {
	manifest: Method[];
	manifestBytes: Uint8Array;
	manifestHash: Uint8Array;
	handlers: Map<number, ServiceMethod>;
	describe: { [name: string]: Value };
};

/**
 * Prüft die Methoden und baut Manifest und Hash. kind 0 und 4 (NOTIFY) brauchen `handler`,
 * kind 1 bis 3 `stream`. Bei NOTIFY wird das Ergebnis des Handlers verworfen.
 */
export function createService(methods: ServiceMethod[]): Service {
	for (const m of methods) {
		const kind = m.kind ?? KIND.call;
		const ok = kind === KIND.call || kind === KIND.notify ? !!m.handler && !m.stream : kind >= KIND.input && kind <= KIND.duplex && !!m.stream && !m.handler;
		if (!ok) throw wireError("manifest", `Methode ${m.name}: Handler passt nicht zu kind ${kind}`);
		// Schemas schon beim Anlegen prüfen (7.2): ein kaputtes Schema ließe jeden Aufruf scheitern
		const bad = m.describe === undefined ? undefined : describeFault(m.describe);
		if (bad) throw wireError("manifest", `Methode ${m.name}: Schema ${bad}`);
	}
	const manifestBytes = encodeManifest(methods.map((m) => ({ name: m.name, id: m.id, kind: m.kind ?? KIND.call })));
	const describe: { [name: string]: Value } = {};
	for (const m of methods) if (m.describe) describe[m.name] = m.describe;
	return { manifest: decodeManifest(manifestBytes), manifestBytes, manifestHash: manifestHash(manifestBytes), handlers: new Map(methods.map((m) => [m.id, m])), describe };
}

export type RpcConfig = {
	/** Offene eingehende Aufrufe (SPEC 6.5); Standard 64. */
	maxInbound?: number;
	/** Eigene offene Aufrufe; weitere warten (SPEC 6.5); Standard 64. */
	maxOutbound?: number;
	/** Ohne offene Aufrufe schließen (SPEC 9.2); Standard 5 min, 0 = nie. */
	idleTimeoutMs?: number;
	/**
	 * Byte-Budget für ITEMs, die die Anwendung noch nicht abgeholt hat (SPEC 6.5, 9.2);
	 * darüber wird nicht mehr vom Socket gelesen. Standard 8 MB.
	 */
	maxBufferedBytes?: number;
	/** Cache für Manifeste der Gegenseite; Standard: eigener pro Verbindung. */
	cache?: ManifestCache;
	/**
	 * Meldet Fehler eigener Handler, die nicht zur Gegenseite gehen (SPEC 6.2, 9.3): Fehler
	 * und Absturz von NOTIFY-Handlern und alles, was als `ERROR 500` hinausgeht. Zum
	 * Protokollieren; der Hook darf nichts senden.
	 */
	onHandlerError?: (method: string, error: unknown) => void;
	/**
	 * Zugang des Knotens (SPEC 8.5, 8.10; access.ts): Tokens laden, zulassen, jeden Aufruf
	 * prüfen. Ohne Zugang ist alles erlaubt (nur für Tests und lokale Werkzeuge).
	 */
	access?: Access;
	/** Eigene Tokens: ihre Refs gehören ins HELLO, `$token` liefert sie aus (8.7). */
	tokens?: TokenBundle[];
	/**
	 * Widerrufe des Knotens (SPEC 8.8; revocations.ts): beantwortet `$revocations` und fragt
	 * die Gegenseite pro Root höchstens einmal pro Intervall ab. Neue Einträge gehen in
	 * den Authorizer von `access`.
	 */
	revocations?: RevocationStore;
	/**
	 * Audit-Log des Knotens (SPEC 9.3; audit.ts): 403, ungültige Tokens, Verbindungsfehler
	 * und Verbindungen, die die Frist der Zulassung nicht schaffen. `serveNode` schreibt
	 * dort auch die abgewiesenen Verbindungen (9.2) hinein.
	 */
	audit?: AuditLog;
	/**
	 * Adressen des Knotens (SPEC 2, 7.1; lookup.ts): beantwortet `$lookup` mit dem eigenen
	 * Record bzw. dem Record-Speicher; jede Verbindung meldet sich dort für den einen Hop an.
	 */
	lookup?: Lookup;
};

/**
 * Ein Aufruf auf einer Seite: der Zustand aus callstate.ts und was die Anwendung noch
 * abholen muss.
 */
type CallEntry = {
	readonly id: number;
	readonly callee: boolean;
	st: CallState;
	/** empfangene ITEMs; höchstens so viele, wie Credits vergeben sind */
	items: Value[];
	/** geschätzte Größe jedes ITEMs in `items` */
	sizes: number[];
	/** Bytes dieses Aufrufs, die noch im Budget der Verbindung zählen */
	held: number;
	/** Aufrufer: Ergebnis oder Fehler für die Anwendung */
	final?: { value?: Value; error?: Error };
	/** Aufgerufener: Eingabe mit DONE beendet */
	inDone: boolean;
	/** Aufgerufener: Schema der Items des Eingabe-Streams (`input`, 7.2) */
	input?: Value;
	/** warten auf die nächste Änderung */
	waiters: Array<() => void>;
	/** Aufgerufener: Handler abbrechen */
	ac?: AbortController;
};

/** Ein laufender Aufruf mit Stream, auf beiden Seiten dieselbe Struktur. */
export type Stream = { readonly conn: RpcConn; readonly entry: CallEntry };

/** Eine Verbindung, über die beide Seiten Aufrufe senden. */
export type RpcConn = {
	sc: SecureConn;
	peer: PeerId | undefined;
	service: Service;
	maxInbound: number;
	maxOutbound: number;
	/** Aufrufe, die auf einen freien Platz warten (SPEC 6.5). */
	waiters: Array<() => void>;
	idleTimeoutMs: number;
	/** Bytes nicht abgeholter ITEMs und Budget (SPEC 6.5) */
	buffered: number;
	maxBuffered: number;
	/** Leseschleife wartet, bis das Budget wieder frei ist */
	readWaiter?: () => void;
	cache: ManifestCache;
	/** eigene Aufrufe, bis die ID frei ist */
	out: Map<number, CallEntry>;
	/** eingehende Aufrufe, bis DONE/ERROR gesendet ist */
	in: Map<number, CallEntry>;
	/** laufende Handler für NOTIFY; zählen wie offene Aufrufe (SPEC 6.5) */
	notes: Set<AbortController>;
	onHandlerError?: (method: string, error: unknown) => void;
	live: Promise<void>;
	setLive: () => void;
	closed: boolean;
	done: Promise<void>;
	setDone: () => void;
	last: number;
	idleTimer?: ReturnType<typeof setInterval>;
	/** Wird abgebaut (SPEC 5.2): schließt, sobald keine Aufrufe mehr offen sind. */
	draining: boolean;
	drainTimer?: ReturnType<typeof setInterval>;
	/** Codierte Frames, die im selben Tick anfallen (Bündelung, SPEC 5). */
	queue: Uint8Array[];
	flushQueued: boolean;
	sentMessages: number;
	sentFrames: number;
	access?: Access;
	/** Peer bei `access` gezählt (accessOpened) */
	counted: boolean;
	/** eigene Tokens nach token-ref (hex) */
	own: Map<string, TokenBundle>;
	/** geschlossener Modus: Peer zugelassen (8.10) */
	admitted: boolean;
	/** Tokens aus dem HELLO werden noch geladen: CALLs warten (8.7), höchstens bis zur Frist */
	helloLoading: boolean;
	/** vor der Zulassung oder während helloLoading zurückgestellte CALLs */
	pending: Array<{ id: number; method: number; args: Value[] }>;
	admitTimer?: ReturnType<typeof setTimeout>;
	revocations?: RevocationStore;
	pollTimer?: ReturnType<typeof setInterval>;
	audit?: AuditLog;
	lookup?: Lookup;
	lookupConn?: LookupConn;
};

/** Startet die Aufrufschicht auf einer Verbindung nach dem HELLO. */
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
		live: new Promise((r) => (setLive = r)),
		setLive: () => setLive(),
		closed: false,
		done: new Promise((r) => (setDone = r)),
		setDone: () => setDone(),
		last: Date.now(),
		draining: false,
		queue: [],
		flushQueued: false,
		sentMessages: 0,
		sentFrames: 0,
		access: cfg.access,
		counted: false,
		own: new Map((cfg.tokens ?? []).map((b) => [toHex(tokenRef(b.token)), b])),
		admitted: !cfg.access || cfg.access.mode === "open",
		helloLoading: false,
		pending: [],
		revocations: cfg.revocations,
		audit: cfg.audit,
		lookup: cfg.lookup,
	};
	if (mayInitiate(sc)) c.setLive();
	if (c.lookup && c.peer) {
		c.lookupConn = { peer: c.peer, ask: (p) => invoke(c, METHOD.lookup, [p]), ready: () => !c.closed && mayInitiate(c.sc) };
		lookupConnOpened(c.lookup, c.lookupConn);
	}
	startAccess(c);
	startRevocationPoll(c);
	void readLoop(c);
	if (c.idleTimeoutMs > 0) {
		c.idleTimer = setInterval(() => {
			if (c.in.size === 0 && c.out.size === 0 && c.notes.size === 0 && Date.now() - c.last >= c.idleTimeoutMs) closeRpc(c);
		}, Math.max(10, c.idleTimeoutMs / 4));
		c.idleTimer.unref?.();
	}
	return c;
}

/** Beendet die Verbindung; offene Aufrufe enden lokal mit 502. */
export function closeRpc(c: RpcConn): void {
	if (c.closed) return;
	c.closed = true;
	if (c.admitTimer) clearTimeout(c.admitTimer);
	if (c.pollTimer) clearInterval(c.pollTimer);
	if (c.counted) accessClosed(c.access!, c.peer!);
	if (c.lookupConn) lookupConnClosed(c.lookup!, c.lookupConn);
	c.pending.length = 0;
	if (c.idleTimer) clearInterval(c.idleTimer);
	if (c.drainTimer) clearInterval(c.drainTimer);
	c.sc.socket.destroy();
	for (const e of [...c.out.values(), ...c.in.values()]) stepEntry(c, e, { type: "conn_lost" });
	for (const ac of c.notes) ac.abort();
	for (const w of c.waiters.splice(0)) w();
	c.readWaiter?.();
	c.setDone();
}

/**
 * Geschätzte Größe eines Werts in Byte, wie er codiert etwa ist; für das Byte-Budget
 * (SPEC 6.5) reicht die Größenordnung.
 */
export function valueSize(v: Value): number {
	if (v instanceof Uint8Array) return v.length + 3;
	if (typeof v === "string") return Buffer.byteLength(v) + 3;
	if (Array.isArray(v)) return v.reduce<number>((n, x) => n + valueSize(x), 3);
	if (v instanceof Map) {
		let n = 3;
		for (const [k, x] of v) n += valueSize(k as Value) + valueSize(x);
		return n;
	}
	if (v !== null && typeof v === "object") return Object.entries(v).reduce<number>((n, [k, x]) => n + Buffer.byteLength(k) + 3 + valueSize(x), 3);
	return 9;
}

/** Gibt Bytes eines Aufrufs im Budget frei und weckt die Leseschleife. */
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

/** Bytes nicht abgeholter ITEMs auf der Verbindung (SPEC 6.5). */
export function bufferedBytes(c: RpcConn): number {
	return c.buffered;
}

/** Offene Aufrufe in beide Richtungen, NOTIFY-Handler eingeschlossen. */
export function openCalls(c: RpcConn): number {
	return c.in.size + c.out.size + c.notes.size;
}

/**
 * Baut eine Verbindung ab (SPEC 5.2): Sie bleibt offen, bis keine Aufrufe mehr offen
 * sind und `graceMs` lang nichts kam oder ging; dann schließt sie. Die Wartezeit fängt
 * Aufrufe ab, die das Gegenüber noch über diese Verbindung schickt, bevor es selbst
 * umgestellt hat.
 */
export function drainRpc(c: RpcConn, graceMs = DEFAULT_DRAIN_GRACE_MS): void {
	if (c.closed || c.draining) return;
	c.draining = true;
	c.last = Date.now();
	c.drainTimer = setInterval(() => {
		if (openCalls(c) === 0 && Date.now() - c.last >= graceMs) closeRpc(c);
	}, Math.max(5, graceMs / 4));
	c.drainTimer.unref?.();
}

/**
 * Wendet ein Ereignis auf einen Aufruf an, setzt die Meldung an die Anwendung um und
 * sendet die Frames des Schritts.
 */
/** `message`: Text eines empfangenen ERROR bzw. des gesendeten bei `fail`. */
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
		// Was die Anwendung noch abholen kann, gehört jetzt ihr, nicht mehr der Verbindung.
		releaseBytes(c, e, e.held);
		if (e.callee) {
			if (c.in.get(e.id) === e) c.in.delete(e.id); // zählt nicht mehr als offen (SPEC 6.5)
		} else if (c.out.get(e.id) === e) {
			c.out.delete(e.id); // ID frei
			c.waiters.shift()?.();
		}
	}
	for (const f of r.send) sendFrame(c, ev.type === "fail" && message && f.type === "error" ? { ...f, message } : f);
	if (!r.local) for (const w of e.waiters.splice(0)) w();
	return r;
}

/**
 * Reiht einen Frame ein; alles bis zum nächsten Durchlauf der Ereignisschleife geht per
 * `setImmediate` gebündelt hinaus (SPEC 5). Nicht `queueMicrotask`: Ein Handler, der Item
 * für Item mit `await` sendet, würde sonst jedes Item einzeln verschicken (Befund 2.8).
 */
function sendFrame(c: RpcConn, f: Frame): void {
	if (c.closed) return;
	const b = encodeFrames([f]);
	if (b.length > MAX_PLAINTEXT) return closeRpc(c);
	c.queue.push(b);
	c.last = Date.now();
	if (!c.flushQueued) {
		c.flushQueued = true;
		setImmediate(() => flush(c));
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

/** Wie viele Noise-Nachrichten und Frames gesendet wurden. */
export function sentStats(c: RpcConn): { messages: number; frames: number } {
	return { messages: c.sentMessages, frames: c.sentFrames };
}

/** Gehört die ID zu den eigenen Aufrufen? Initiator ungerade, Responder gerade (SPEC 6.1). */
function ownId(c: RpcConn, id: number): boolean {
	return (id % 2 === 1) === c.sc.initiator;
}

async function readLoop(c: RpcConn): Promise<void> {
	try {
		for (;;) {
			const msg = await recv(c.sc);
			c.setLive(); // Sendesperre aufheben (B7)
			c.last = Date.now();
			for (const f of decodeFrames(msg))
				if (!handleFrame(c, f)) {
					auditConn(c, "conn", "protocol");
					return;
				}
			// Byte-Budget (SPEC 6.5): nicht weiterlesen, bis die Anwendung abgeholt hat.
			// Der Transport pausiert den Socket, sobald sein eigener Puffer voll ist.
			while (c.buffered > c.maxBuffered && !c.closed) await new Promise<void>((r) => (c.readWaiter = r));
			if (c.closed) return;
		}
	} catch (e) {
		// Verbindungsende oder Verbindungsfehler (SPEC 5.1). Ins Audit-Log nur Fehler des
		// Protokolls: Länge 0 oder Entschlüsselung (transport), Frames (protocol).
		if (isWireError(e, "connection")) auditConn(c, "conn", "transport");
		else if (isWireError(e) && e.code !== "closed") auditConn(c, "conn", "protocol");
	} finally {
		closeRpc(c);
	}
}

/** false = Verbindungsfehler. */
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
			return true; // PAD: ignorieren
	}
	const e = ownId(c, f.id) ? c.out.get(f.id) : c.in.get(f.id);
	// Items des Eingabe-Streams gegen `input` aus $describe (7.2): der erste Verstoß beendet
	// den Aufruf mit 400, der Handler wird abgebrochen
	if (e && f.type === "item" && e.input !== undefined && callActive(e.st)) {
		const bad = checkSchema(e.input, f.value);
		if (bad) {
			stepEntry(c, e, { type: "fail", code: CODE.badRequest }, schemaMessage(bad, "input"));
			e.ac?.abort();
			return true;
		}
	}
	if (e) stepEntry(c, e, ev, f.type === "error" ? f.message : undefined); // unbekannte ID: ignorieren (SPEC 6.2)
	return true;
}

function handleCall(c: RpcConn, id: number, method: number, args: Value[]): boolean {
	if (ownId(c, id) || c.in.has(id) || c.pending.some((p) => p.id === id)) return false; // falsche Parität oder ID aktiv (SPEC 5.1)
	if (c.in.size + c.notes.size + c.pending.length >= c.maxInbound) {
		sendFrame(c, { type: "error", id, code: CODE.tooMany });
		return true;
	}
	// Geschlossener Modus (8.10): bis zur Zulassung nur $token und $present; in beiden Modi
	// warten CALLs, bis die Tokens aus dem HELLO geladen sind (8.7).
	if ((!c.admitted || c.helloLoading) && method !== METHOD.token && method !== METHOD.present) {
		c.pending.push({ id, method, args });
		return true;
	}
	let m: ServiceMethod | undefined;
	if (method === METHOD.manifest) m = { name: "$manifest", id: method, handler: () => c.service.manifestBytes };
	else if (method === METHOD.describe) m = { name: "$describe", id: method, handler: () => c.service.describe };
	else if (method === METHOD.token) m = { name: "$token", id: method, handler: (call) => tokenAnswer(c, call.args) };
	else if (method === METHOD.present) m = { name: "$present", id: method, handler: (call) => presentAnswer(c, call.args) };
	else if (method === METHOD.revocations && c.revocations) m = { name: "$revocations", id: method, kind: KIND.output, stream: (call, _in, out) => revocationsAnswer(c, call.args, out) };
	else if (method === METHOD.lookup && c.lookup) m = { name: "$lookup", id: method, handler: (call) => lookupHandler(c, call.args) };
	else m = c.service.handlers.get(method);
	if (!m) {
		sendFrame(c, { type: "error", id, code: CODE.notFound });
		return true;
	}
	if ((method < FIRST_APP_METHOD_ID && method !== METHOD.token && method !== METHOD.present && method !== METHOD.revocations && method !== METHOD.lookup && args.length !== 0) || m.kind === KIND.notify) {
		sendFrame(c, { type: "error", id, code: CODE.badRequest }); // CALL an kind 4: 400 (SPEC 6.2)
		return true;
	}
	if (method >= FIRST_APP_METHOD_ID && !allowed(c, m, args)) {
		auditConn(c, "forbidden", m.name);
		sendFrame(c, { type: "error", id, code: CODE.forbidden }); // SPEC 8.5
		return true;
	}
	// Argumente gegen das Schema aus $describe (7.2, 9.3), erst nach der Berechtigung
	const schema = m.describe?.["args"];
	const bad = schema === undefined ? undefined : checkSchema(schema, args);
	if (bad) {
		sendFrame(c, { type: "error", id, code: CODE.badRequest, message: schemaMessage(bad) });
		return true;
	}
	const e: CallEntry = { id, callee: true, st: newCallState(true, m.kind ?? KIND.call, id), items: [], sizes: [], held: 0, inDone: false, waiters: [], ac: new AbortController(), input: m.describe?.["input"] };
	c.in.set(id, e);
	void runHandler(c, e, m, { peer: c.peer, method: m.name, args, conn: c });
	return true;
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
	if (error === undefined) {
		try {
			const b = encodeFrames([{ type: "done", id: e.id, result: result ?? null }]);
			if (b.length <= MAX_PLAINTEXT) {
				stepEntry(c, e, { type: "finish", value: result ?? null }); // nach Abbruch: verworfen
				return;
			}
		} catch {
			// nicht codierbar → 500
		}
		error = new Error("Ergebnis nicht codierbar");
	}
	let code: number = CODE.internal; // keine Details nach außen (9.3)
	let message: string | undefined;
	if (isCallError(error) && sendableCode(error.callCode)) {
		code = error.callCode;
		message = error.callMessage ? truncateUtf8(error.callMessage, MESSAGE_MAX) : undefined;
	} else if (callActive(e.st)) {
		reportHandlerError(c, m.name, error); // geht nur als 500 hinaus
	}
	stepEntry(c, e, { type: "fail", code }, message); // nach Abbruch: verworfen
}

/**
 * Startet den Handler einer Methode mit kind 4. Alles andere wird still verworfen:
 * unbekannte Methode, kind ≠ 4, über der Grenze offener Aufrufe (SPEC 6.2, 6.5).
 */
function handleNotify(c: RpcConn, method: number, args: Value[]): void {
	const m = c.service.handlers.get(method);
	if (!m?.handler || m.kind !== KIND.notify || c.in.size + c.notes.size >= c.maxInbound) return;
	if (!c.admitted) return; // vor der Zulassung: still verwerfen (8.10)
	if (!allowed(c, m, args)) {
		auditConn(c, "forbidden", m.name); // still verwerfen, aber protokollieren (8.5, 9.3)
		return;
	}
	const schema = m.describe?.["args"];
	if (schema !== undefined && checkSchema(schema, args)) return; // falsche Argumente: still verwerfen (6.2, 9.3)
	const ac = new AbortController();
	c.notes.add(ac);
	void (async () => {
		try {
			await m.handler!({ peer: c.peer, method: m.name, args, conn: c }, ac.signal);
		} catch (err) {
			reportHandlerError(c, m.name, err); // nie senden (SPEC 6.2)
		} finally {
			c.notes.delete(ac);
		}
	})();
}

/** Ruft `onHandlerError` auf; ein Fehler im Hook selbst wird verschluckt. */
function reportHandlerError(c: RpcConn, method: string, error: unknown): void {
	try {
		c.onHandlerError?.(method, error);
	} catch {
		// der Hook darf die Verbindung nicht stören
	}
}

/** Wartet, bis der Responder senden darf (B7). */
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

/** Sendet ein NOTIFY an eine Methode mit kind 4: keine Antwort, keine ID (SPEC 6). */
export async function notifyId(c: RpcConn, method: number, args: Value[] = [], signal?: AbortSignal): Promise<void> {
	if (encodeFrames([{ type: "notify", method, args }]).length > MAX_PLAINTEXT) throw wireError("value", "NOTIFY größer als 65519 Byte");
	await waitLive(c, signal);
	if (c.closed) throw callError(CODE.connectionLost);
	sendFrame(c, { type: "notify", method, args });
}

/** Sendet ein NOTIFY über den Namen der Methode. */
export async function notifyName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<void> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	if (m.kind !== KIND.notify) throw callError(CODE.badRequest, "Methode ist kein notify");
	return notifyId(c, m.id, args, signal);
}

/** Wartet auf die nächste Änderung eines Aufrufs oder den Abbruch über `signal`. */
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

const abortReason = (signal?: AbortSignal) => signal?.reason ?? wireError("aborted", "abgebrochen");

/**
 * Vergibt eine ID und sendet CALL. Der Responder wartet vorher, bis die Sendesperre
 * aufgehoben ist (B7); höchstens maxOutbound eigene Aufrufe sind offen (SPEC 6.5).
 */
async function openCall(c: RpcConn, method: number, kind: number, args: Value[], signal?: AbortSignal): Promise<CallEntry> {
	const aborted = () => abortReason(signal);
	await waitLive(c, signal);
	if (encodeFrames([{ type: "call", id: Number.MAX_SAFE_INTEGER, method, args }]).length > MAX_PLAINTEXT) throw wireError("value", "Aufruf größer als 65519 Byte");
	while (c.out.size >= c.maxOutbound && !c.closed) await waitSlot(c, signal, aborted);
	if (c.closed) throw callError(CODE.connectionLost);
	let id = c.sc.initiator ? 1 : 0;
	while (c.out.has(id)) id += 2; // kleinste freie ID (SPEC 6.1)
	const e: CallEntry = { id, callee: false, st: newCallState(false, kind, id), items: [], sizes: [], held: 0, inDone: false, waiters: [] };
	c.out.set(id, e);
	sendFrame(c, { type: "call", id, method, args });
	return e;
}

/** Ergebnis eines eigenen Aufrufs; bei Abbruch über `signal` geht ERROR 499 hinaus. */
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
 * Ruft eine Methode mit kind 0 über ihre ID auf. Der Responder wartet vorher, bis die
 * Sendesperre aufgehoben ist (B7). Bei Abbruch über `signal` wird ERROR 499 gesendet.
 */
export async function invoke(c: RpcConn, method: number, args: Value[] = [], signal?: AbortSignal): Promise<Value> {
	return finalOf(c, await openCall(c, method, KIND.call, args, signal), signal);
}

/** Ruft eine Methode mit kind 1 bis 3 über ihre ID auf. */
export async function openStream(c: RpcConn, method: number, kind: number, args: Value[] = [], signal?: AbortSignal): Promise<Stream> {
	if (kind < KIND.input || kind > KIND.duplex) throw wireError("invalid", `kind ${kind} ist kein Stream`);
	return { conn: c, entry: await openCall(c, method, kind, args, signal) };
}

/** Ruft eine Methode mit Stream über ihren Namen auf. */
export async function openStreamName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<Stream> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	return openStream(c, m.id, m.kind, args, signal);
}

/** Fehler, wenn eine Aktion nicht mehr geht: der Fehler des Aufrufs, sonst „geschlossen“. */
function endError(e: CallEntry): Error {
	if (e.final?.error) return e.final.error;
	if (e.callee && !callActive(e.st)) return wireError("aborted", "abgebrochen");
	return wireError("closed", "Stream geschlossen");
}

/** Abbruch über `signal`: Der Aufrufer sendet ERROR 499, der Aufgerufene endet nur. */
function abortStream(s: Stream, signal?: AbortSignal): Error {
	if (!s.entry.callee) stepEntry(s.conn, s.entry, { type: "cancel" });
	return abortReason(signal);
}

/** Sendet ein ITEM. Ohne Credit wartet es, bis die Gegenseite CREDIT schickt (SPEC 6.3). */
export async function streamSend(s: Stream, value: Value, signal?: AbortSignal): Promise<void> {
	if (encodeFrames([{ type: "item", id: s.entry.id, value }]).length > MAX_PLAINTEXT) throw wireError("value", "Item größer als 65519 Byte");
	for (;;) {
		if (signal?.aborted) throw abortStream(s, signal);
		const r = stepEntry(s.conn, s.entry, { type: "send_item", value });
		if (!r.local) return;
		if (r.local === "invalid") throw endError(s.entry);
		if (!(await changed(s.entry, signal))) throw abortStream(s, signal);
	}
}

/** Schließt die Eingabe mit DONE (nur Aufrufer mit Input-Bit). */
export function streamCloseSend(s: Stream): void {
	if (stepEntry(s.conn, s.entry, { type: "send_done" }).local) throw endError(s.entry);
}

/**
 * Liefert das nächste ITEM oder `{ done: true }` am Ende (das Ergebnis liefert
 * `streamResult`); nach einem Fehler wirft es den Fehler des Aufrufs. Jedes abgeholte
 * ITEM gilt als verarbeitet; nach 8 geht CREDIT hinaus.
 */
export async function streamRecv(s: Stream, signal?: AbortSignal): Promise<{ done: false; value: Value } | { done: true }> {
	const e = s.entry;
	for (;;) {
		if (signal?.aborted) throw abortStream(s, signal); // auch wenn noch Items im Puffer liegen
		if (e.items.length > 0) {
			const value = e.items.shift()!;
			releaseBytes(s.conn, e, e.sizes.shift()!);
			stepEntry(s.conn, e, { type: "consumed" });
			return { done: false, value };
		}
		if (e.callee ? e.inDone : e.final && !e.final.error) return { done: true };
		if (!callActive(e.st)) throw endError(e);
		if (!(await changed(e, signal))) throw abortStream(s, signal);
	}
}

/** Wartet auf das Ergebnis eines eigenen Aufrufs; nicht abgeholte ITEMs werden verworfen. */
export function streamResult(s: Stream, signal?: AbortSignal): Promise<Value> {
	if (s.entry.callee) return Promise.reject(wireError("invalid", "nur für eigene Aufrufe"));
	return finalOf(s.conn, s.entry, signal);
}

/** Bricht einen eigenen Aufruf ab (ERROR 499, SPEC 6.2). */
export function streamCancel(s: Stream): void {
	if (!s.entry.callee) stepEntry(s.conn, s.entry, { type: "cancel" });
}

/** Ist der Aufruf zu Ende (Ergebnis oder Fehler da, bzw. beim Aufgerufenen abgeschlossen)? */
export function streamEnded(s: Stream): boolean {
	return s.entry.final !== undefined || !callActive(s.entry.st);
}

/** Liest die Items eines Streams bis zum Ende; `break` bricht einen eigenen Aufruf ab. */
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
		if (!ended && !streamEnded(s)) streamCancel(s); // nur eigene Aufrufe; beim Aufgerufenen wirkungslos
	}
}

/** Eingabe ohne Items (Handler mit kind 2). */
async function* noItems(): AsyncGenerator<Value, void, undefined> {}

/** Ungelesene ITEMs eines Streams (für Tests: der Puffer bleibt im Credit-Fenster). */
export function streamBuffered(s: Stream): number {
	return s.entry.items.length;
}

/** Manifest der Gegenseite: aus dem Cache oder über `$manifest`, geprüft gegen den Hash aus dem HELLO. */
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
		closeRpc(c); // falsches Manifest: Gegenseite verhält sich falsch
		throw e;
	}
	cachePut(c.cache, peer, hash, ms);
	return ms;
}

/** Ruft eine Methode über ihren Namen auf (Manifest bei Bedarf laden). */
export async function invokeName(c: RpcConn, name: string, args: Value[] = [], signal?: AbortSignal): Promise<Value> {
	const m = findMethod(await remoteManifest(c, signal), name);
	if (!m) throw callError(CODE.notFound, name);
	if (m.kind !== KIND.call) throw callError(CODE.badRequest, "Methode ist kein einfacher Aufruf");
	return invoke(c, m.id, args, signal);
}

/** Ruft `$describe` der Gegenseite auf. */
export function describe(c: RpcConn, signal?: AbortSignal): Promise<Value> {
	return invoke(c, METHOD.describe, [], signal);
}

/** Gleiche kanonische Codierung? Hilfsfunktion für Tests. */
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
		if (signal?.aborted) return reject(aborted()); // schon vorher abgebrochen
		c.waiters.push(wake);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

const utf8 = new TextEncoder();

/** Kürzt einen Text auf höchstens max Byte UTF-8, an einer Zeichengrenze (SPEC 6.4). */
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

// ---- Zugang (SPEC 8.5, 8.7, 8.10) ----

/** Darf der Peer diese Anwendungsmethode aufrufen? Ohne Zugang: ja. */
function allowed(c: RpcConn, m: ServiceMethod, args: Value[]): boolean {
	if (!c.access) return true;
	if (!c.peer) return false;
	return authorize(c.access.authorizer, { peer: c.peer, method: m.name, kind: m.kind ?? KIND.call, args, now: new Date() }).allow;
}

/** Zählt den Peer, lädt die Tokens aus dem HELLO und startet die Frist der Zulassung. */
function startAccess(c: RpcConn): void {
	const a = c.access;
	if (!a) return;
	if (!c.peer) {
		closeRpc(c);
		return;
	}
	accessOpened(a, c.peer);
	c.counted = true;
	const refs = c.sc.remoteHello?.tokenRefs ?? [];
	c.helloLoading = refs.length > 0;
	if (!c.admitted) {
		c.admitTimer = setTimeout(() => {
			c.helloLoading = false;
			if (peerTokenCount(a.authorizer, c.peer!) > 0) return admit(c);
			auditConn(c, "rejected", "admission");
			closeRpc(c);
		}, a.admissionMs);
		c.admitTimer.unref?.();
	} else if (c.helloLoading) {
		// offener Modus: nicht länger als die Frist auf die Tokens warten
		c.admitTimer = setTimeout(() => {
			c.helloLoading = false;
			flushPending(c);
		}, a.admissionMs);
		c.admitTimer.unref?.();
	}
	void loadTokens(c, refs).then(() => {
		c.helloLoading = false;
		if (peerTokenCount(a.authorizer, c.peer!) > 0) admit(c);
		if (c.admitted) {
			if (c.admitTimer) clearTimeout(c.admitTimer);
			flushPending(c);
		}
	});
}

/** Zulassen: zurückgestellte CALLs jetzt bearbeiten. */
function admit(c: RpcConn): void {
	if (c.admitted || c.closed) return;
	c.admitted = true;
	if (c.admitTimer) clearTimeout(c.admitTimer);
	flushPending(c);
}

/** Zurückgestellte CALLs bearbeiten, sobald der Peer zugelassen ist und die HELLO-Tokens da sind. */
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
 * Lädt Tokens zu den Refs: aus dem Speicher oder mit `$token` vom Peer (Hash geprüft,
 * 8.7), dann `addToken`. Höchstens `tokensPerPeer` Refs; Fehler einzelner Tokens zählen nicht.
 */
async function loadTokens(c: RpcConn, refs: Uint8Array[]): Promise<void> {
	const a = c.access!;
	await Promise.all(
		refs.slice(0, a.authorizer.limits.tokensPerPeer).map(async (ref) => {
			if (!(ref instanceof Uint8Array) || ref.length !== 16) return;
			let b = storeGet(a.store, ref);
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
			const res = addToken(a.authorizer, c.peer!, b);
			if (res === "ok" && fetched) storePut(a.store, b);
			else if (res !== "ok" && res !== "duplicate") auditConn(c, "token", res);
			if (res === "ok" && b.rootPqKey) learnPqKeys(c);
		}),
	);
}

/**
 * Kennt der Authorizer einen neuen ML-DSA-Schlüssel, prüft der Widerrufs-Speicher damit seine
 * wartenden Einträge (11.4). Ein Token, das dort schon widerrufen war, fällt so sofort wieder
 * heraus, vor der Zulassung.
 */
function learnPqKeys(c: RpcConn): void {
	const s = c.revocations;
	const az = c.access?.authorizer;
	if (!s || !az) return;
	const ids = learnRootPqKeys(s, (id) => rootPqKeyOf(az, id));
	if (ids.length > 0) revoke(az, ids);
}

/** `$token(token-ref)`: eigenes Token ausliefern (7.1). */
function tokenAnswer(c: RpcConn, args: Value[]): Value {
	const ref = args[0];
	if (args.length !== 1 || !(ref instanceof Uint8Array) || ref.length !== 16) throw callError(CODE.badRequest, "token-ref erwartet");
	const b = c.own.get(toHex(ref));
	if (!b) throw callError(CODE.notFound);
	return bundleValue(b);
}

/** `$present([* token-ref])`: Tokens nachreichen; antwortet, wenn sie geladen sind (7.1). */
async function presentAnswer(c: RpcConn, args: Value[]): Promise<Value> {
	const refs = args[0];
	if (args.length !== 1 || !Array.isArray(refs) || !refs.every((r) => r instanceof Uint8Array && r.length === 16)) throw callError(CODE.badRequest, "Liste von token-refs erwartet");
	if (!c.access || !c.peer) return null;
	await loadTokens(c, refs as Uint8Array[]);
	if (peerTokenCount(c.access.authorizer, c.peer) > 0) admit(c);
	return null;
}

/**
 * `$lookup([peer-id])` (SPEC 7.1): den eigenen Record bekommt jeder zugelassene Peer;
 * fremde Records nur mit Recht `$lookup`, sonst 403 (wie Anwendungsmethoden, 8.5).
 */
async function lookupHandler(c: RpcConn, args: Value[]): Promise<Value> {
	const l = c.lookup!;
	const peer = lookupArgs(args);
	if (!peer) throw callError(CODE.badRequest, "args[0]: Peer-ID erwartet");
	const self = equalBytes(peer, l.identity.peerId);
	if (!self && !allowed(c, { name: "$lookup", id: METHOD.lookup, handler: () => null }, args)) {
		auditConn(c, "forbidden", "$lookup");
		throw callError(CODE.forbidden);
	}
	return lookupAnswer(l, peer, true);
}

/** Fragt den Peer nach dem Record einer Peer-ID (`$lookup`, 7.1); Ergebnis ungeprüft. */
export async function lookupPeer(c: RpcConn, peer: PeerId, signal?: AbortSignal): Promise<Uint8Array[]> {
	const r = await invoke(c, METHOD.lookup, [peer], signal);
	if (!Array.isArray(r) || !r.every((x) => x instanceof Uint8Array)) throw callError(CODE.badRequest, "$lookup: Liste von Records erwartet");
	return r as Uint8Array[];
}

/** Reicht eigene Tokens nach (`$present`); die Gegenseite holt sie mit `$token`. */
export async function presentTokens(c: RpcConn, bundles: TokenBundle[], signal?: AbortSignal): Promise<void> {
	for (const b of bundles) c.own.set(toHex(tokenRef(b.token)), b);
	await invoke(c, METHOD.present, [bundles.map((b) => tokenRef(b.token))], signal);
}

// ---- Widerruf (SPEC 8.8) ----

/** Höchstens so viele Einträge nimmt eine Abfrage an; der Rest kommt mit der nächsten. */
export const MAX_REVOCATIONS_PER_POLL = 10_000;

/** `$revocations(root-id, since)`: Einträge mit `seq > since` als Items, Ergebnis die höchste `seq` (`null`: Root unbekannt). */
async function revocationsAnswer(c: RpcConn, args: Value[], out: (v: Value) => Promise<void>): Promise<Value> {
	const [rootId, since] = args;
	if (args.length !== 2 || !(rootId instanceof Uint8Array) || typeof since !== "number" || !Number.isSafeInteger(since) || since < 0) throw callError(CODE.badRequest, "[root-id, since] erwartet");
	const r = revocationsSince(c.revocations!, rootId, since);
	for (const e of r.entries) await out(e);
	return r.maxSeq;
}

/** Fragt die Gegenseite regelmäßig ab: beim Start und dann so, dass jeder Root höchstens `pollMs` wartet. */
function startRevocationPoll(c: RpcConn): void {
	const s = c.revocations;
	if (!s) return;
	void pollRevocations(c);
	c.pollTimer = setInterval(() => void pollRevocations(c), Math.max(50, Math.min(60_000, s.pollMs / 4)));
	c.pollTimer.unref?.();
}

/**
 * Fragt bei der Gegenseite neue Widerrufe ab, für jeden Root, dessen letzte Abfrage
 * (über alle Verbindungen) mindestens `pollMs` her ist, oder mit `force` sofort. Neue
 * Einträge kommen in den Speicher und in den Authorizer. Gibt die Zahl neuer Einträge zurück.
 */
export async function pollRevocations(c: RpcConn, force = false): Promise<number> {
	const s = c.revocations;
	if (!s || c.closed) return 0;
	// Gelöschte Einträge (bis vorbei) auch im Authorizer vergessen (8.8)
	const before = new Map(revokedIds(s).map((id) => [toHex(id), id]));
	pruneRevocations(s);
	for (const id of revokedIds(s)) before.delete(toHex(id));
	if (c.access && before.size) forgetRevoked(c.access.authorizer, [...before.values()]);
	const added: Uint8Array[] = [];
	if (c.access) {
		const az = c.access.authorizer;
		added.push(...learnRootPqKeys(s, (id) => rootPqKeyOf(az, id)));
	}
	for (const root of s.roots.values()) {
		const now = Date.now();
		if (root.polling || (!force && now - root.lastPoll < s.pollMs)) continue;
		root.polling = true;
		const prev = root.lastPoll;
		root.lastPoll = now;
		try {
			// ab der höchsten lückenlosen seq, damit eine Lücke beim nächsten Mal gefüllt wird
			const st = await openStream(c, METHOD.revocations, KIND.output, [root.rootId, root.gapless]);
			let n = 0;
			for await (const v of items(st)) {
				if (++n > MAX_REVOCATIONS_PER_POLL) {
					streamCancel(st);
					break;
				}
				if (!(v instanceof Uint8Array)) continue;
				const r = addRevocation(s, v);
				if (r.result === "ok") added.push(r.revocation!.revocationId);
			}
			// Root unbekannt (null) oder Fehler: eine andere Verbindung darf es gleich versuchen.
			// 404: die Gegenseite bietet $revocations nicht an; zählt als Abfrage.
			if (n <= MAX_REVOCATIONS_PER_POLL && (await streamResult(st)) === null) root.lastPoll = prev;
		} catch (e) {
			if (!isCallError(e, CODE.notFound)) root.lastPoll = prev;
		} finally {
			root.polling = false;
		}
	}
	if (added.length > 0 && c.access) revoke(c.access.authorizer, added);
	return added.length;
}

/**
 * Eintrag ins Audit-Log (9.3) mit der Peer-ID dieser Verbindung. Die IP-Adresse nur bei
 * Ereignissen der Verbindung (`conn`, `rejected`), nicht bei Aufrufen und Tokens.
 */
function auditConn(c: RpcConn, kind: "forbidden" | "token" | "conn" | "rejected", detail: string): void {
	if (!c.audit) return;
	const ip = kind === "conn" || kind === "rejected" ? c.sc.socket.remoteAddress : undefined;
	audit(c.audit, kind, { peer: c.peer, ip, detail });
}
