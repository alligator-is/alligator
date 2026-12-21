/**
 * Aufruf-API für Anwendungen (Phase 2, Schritt 2.4): ein Aufruf pro Funktion, je nach
 * kind der Methode (SPEC 6).
 *
 *   const n = await call(conn, "add", [1, 2]);                  // kind 0
 *   for await (const x of source(conn, "count", [10])) …        // kind 2, Ergebnis: .result
 *   const sum = await sink(conn, "sum", [], [1, 2, 3]);         // kind 1
 *   const d = duplex(conn, "pipe"); await d.send(1); …           // kind 3
 *
 * Methoden werden über den Namen (Manifest der Gegenseite) oder die ID adressiert. Über den
 * Namen prüft die Bibliothek das kind und lehnt einen falschen Aufruf lokal mit 400 ab,
 * ohne zu senden (SPEC 6.2). Abbruch über `signal` oder `cancel()`: Der Aufrufer sendet
 * `ERROR 499` (SPEC 6.2). Handler bekommen `(call, input, output, signal)` (rpc.ts).
 *
 * Nur Funktionen und einfache Objekte; der Zustand liegt in rpc.ts.
 */
import type { Value } from "./cbor.ts";
import { wireError } from "./errors.ts";
import { findMethod, KIND } from "./manifest.ts";
import {
	callError,
	CODE,
	invoke,
	items,
	notifyId,
	openStream,
	remoteManifest,
	streamCancel,
	streamCloseSend,
	streamEnded,
	streamRecv,
	streamResult,
	streamSend,
	type RpcConn,
	type Stream,
} from "./rpc.ts";

/** Methode über ihren Namen (aus dem Manifest der Gegenseite) oder ihre ID. */
export type MethodRef = string | number;
export type CallOptions = { signal?: AbortSignal };

/** Aufruf mit Ausgabe (kind 2): die Items als async iterable, das Ergebnis getrennt. */
export type SourceCall = AsyncIterable<Value> & {
	/** Ergebnis aus `DONE`; Fehler des Aufrufs als `CallError`. */
	readonly result: Promise<Value>;
	/** Bricht ab (`ERROR 499`); auch `break` in `for await` bricht ab. */
	cancel(): void;
};

/** Aufruf in beide Richtungen (kind 3). */
export type DuplexCall = SourceCall & {
	/** Sendet ein Item; ohne Credit wartet es (SPEC 6.3). */
	send(value: Value): Promise<void>;
	/** Schließt die Eingabe mit `DONE`. */
	close(): Promise<void>;
};

const KIND_NAME: Record<number, string> = { 0: "call", 1: "sink", 2: "source", 3: "duplex", 4: "notify" };
const noop = () => {};

/** Löst Name oder ID auf und prüft über den Namen das kind (SPEC 6.2). */
async function methodId(c: RpcConn, ref: MethodRef, kind: number, signal?: AbortSignal): Promise<number> {
	if (typeof ref === "number") return ref;
	const m = findMethod(await remoteManifest(c, signal), ref);
	if (!m) throw callError(CODE.notFound, ref);
	if (m.kind !== kind) throw callError(CODE.badRequest, `${ref} ist ${KIND_NAME[m.kind] ?? m.kind}, nicht ${KIND_NAME[kind]}`);
	return m.id;
}

/** Signal des Aufrufers plus eigener Abbruch über `cancel()`. */
function cancelSignal(signal?: AbortSignal): { ac: AbortController; signal: AbortSignal } {
	const ac = new AbortController();
	return { ac, signal: signal ? AbortSignal.any([signal, ac.signal]) : ac.signal };
}

async function openRef(c: RpcConn, ref: MethodRef, kind: number, args: Value[], signal: AbortSignal): Promise<Stream> {
	return openStream(c, await methodId(c, ref, kind, signal), kind, args, signal);
}

/** Ein Promise, dessen Ablehnung nicht als „unbehandelt“ gilt, wenn niemand wartet. */
function quiet<T>(p: Promise<T>): Promise<T> {
	p.catch(noop);
	return p;
}

/** Einfacher Aufruf (kind 0). */
export async function call(c: RpcConn, ref: MethodRef, args: Value[] = [], opts: CallOptions = {}): Promise<Value> {
	return invoke(c, await methodId(c, ref, KIND.call, opts.signal), args, opts.signal);
}

/** NOTIFY (kind 4): keine Antwort; ob es ankommt, erfährt der Sender nicht. */
export async function notify(c: RpcConn, ref: MethodRef, args: Value[] = [], opts: CallOptions = {}): Promise<void> {
	return notifyId(c, await methodId(c, ref, KIND.notify, opts.signal), args, opts.signal);
}

function sourceOf(opened: Promise<Stream>, ac: AbortController, signal: AbortSignal): SourceCall {
	quiet(opened);
	const result = quiet(opened.then((s) => streamResult(s, signal)));
	let used = false;
	return {
		result,
		cancel() {
			ac.abort(wireError("aborted", "abgebrochen"));
			opened.then(streamCancel, noop);
		},
		[Symbol.asyncIterator]() {
			if (used) throw wireError("invalid", "Items lassen sich nur einmal lesen");
			used = true;
			return (async function* () {
				yield* items(await opened, signal);
			})();
		},
	};
}

/**
 * Aufruf mit Ausgabe (kind 2). Der Aufruf startet sofort; die Items kommen über
 * `for await`, das Ergebnis über `.result`. Die Items lassen sich nur einmal lesen.
 */
export function source(c: RpcConn, ref: MethodRef, args: Value[] = [], opts: CallOptions = {}): SourceCall {
	const { ac, signal } = cancelSignal(opts.signal);
	return sourceOf(openRef(c, ref, KIND.output, args, signal), ac, signal);
}

/**
 * Aufruf mit Eingabe (kind 1): sendet alle Items aus `input`, schließt die Eingabe und
 * liefert das Ergebnis. Endet der Aufgerufene vorher (SPEC 6.2), hört das Senden auf und
 * sein Ergebnis zählt. Wirft `input`, wird der Aufruf abgebrochen.
 */
export async function sink(c: RpcConn, ref: MethodRef, args: Value[], input: Iterable<Value> | AsyncIterable<Value>, opts: CallOptions = {}): Promise<Value> {
	const s = await openRef(c, ref, KIND.input, args, opts.signal ?? new AbortController().signal);
	try {
		for await (const v of input) {
			if (streamEnded(s)) break;
			await streamSend(s, v, opts.signal);
		}
	} catch (err) {
		if (!streamEnded(s)) {
			streamCancel(s);
			throw err;
		}
		// Der Aufgerufene hat schon geantwortet: sein Ergebnis zählt.
	}
	if (!streamEnded(s)) streamCloseSend(s);
	return streamResult(s, opts.signal);
}

/**
 * Aufruf in beide Richtungen (kind 3): `send` und `close` für die Eingabe, `for await`
 * für die Ausgabe, `.result` für das Ergebnis.
 */
export function duplex(c: RpcConn, ref: MethodRef, args: Value[] = [], opts: CallOptions = {}): DuplexCall {
	const { ac, signal } = cancelSignal(opts.signal);
	const opened = openRef(c, ref, KIND.duplex, args, signal);
	return {
		...sourceOf(opened, ac, signal),
		async send(value) {
			await streamSend(await opened, value, signal);
		},
		async close() {
			const s = await opened;
			if (!streamEnded(s)) streamCloseSend(s);
		},
	};
}
