/**
 * What changes with the keys of a running node (SPEC 2.6): somebody has put a newer `renewals.key`
 * next to node.json, the time of a switch comes near, or a peer is excluded. Same behaviour as
 * go/key_watch.go and rust/src/key_watch.rs.
 */
import { statSync } from "node:fs";
import { equalBytes, toHex } from "./bytes.ts";
import { announceKeys, type NodeKeys, SWITCH_AHEAD_MS } from "./node-keys.ts";
import { isAlligatorError } from "./errors.ts";
import { encodeKeyRing, type KeyRing, loadKeyRing, mergeKeyRing, saveKeyRing } from "./renewals.ts";

/** How often a node looks at `renewals.key` and at the time (ms). */
export const KEY_WATCH_MS = 10_000;

export type KeyWatchOptions = {
	keys: NodeKeys;
	/** Path of `renewals.key`. */
	file: string;
	/** The ring says something new: whoever is excluded now has to go. */
	changed: () => void;
	/** The same, and it came from the file: the connected peers do not know it yet. */
	read?: () => void;
	/** With every look by itself: what else may be due. An error there waits for the next one. */
	duty?: () => void;
	/** The network keys under which the node publishes are others than before. */
	names: () => void;
	/** Whose renewals stay whatever others say, see `firmIds`. */
	firm?: () => Uint8Array[];
	/** Tests: another time than `KEY_WATCH_MS`. */
	tickMs?: number;
};

/** The watch of a running node; `stopKeyWatch` ends it. */
export type KeyWatch = {
	options: KeyWatchOptions;
	/** State of the file when it was read or written last, see {@link stateOf}; undefined: not looked at yet. */
	seen: string | undefined;
	/** The ring has something the file lacks. If it cannot be written now, e.g. because another program has the file open: with every look again. */
	unwritten: boolean;
	/** State of the file when it could not be decoded; undefined: it could. */
	broken?: string | undefined;
	/** What `names` was called for last. */
	published: string;
	timer: NodeJS.Timeout;
};

/** Not to be read at this moment, e.g. while somebody replaces it: next time. */
const LOCKED = "?";
/** What tells one state of the file from another; empty if there is none. */
function stateOf(file: string): string {
	try {
		const s = statSync(file);
		return `${s.mtimeMs} ${s.size} ${s.ino}`;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ENOENT" ? "" : LOCKED;
	}
}

const publishedOf = (k: NodeKeys) => announceKeys(k, 0, SWITCH_AHEAD_MS).map(toHex).join();

/**
 * Starts to look. The first look compares ring and file in any case: the file may be another one than
 * when the node loaded it, and the ring may have heard of something since.
 */
export function startKeyWatch(options: KeyWatchOptions): KeyWatch {
	const w: KeyWatch = {
		options,
		seen: undefined,
		unwritten: false,
		published: publishedOf(options.keys),
		timer: setInterval(() => {
			keyWatchTick(w);
			try {
				options.duty?.();
			} catch {
				// e.g. a file that is locked at this moment
			}
		}, options.tickMs ?? KEY_WATCH_MS),
	};
	w.timer.unref();
	return w;
}

export const stopKeyWatch = (w: KeyWatch): void => clearInterval(w.timer);

/** Looks now: reads the file if it is another one, and tells what has changed. */
export function keyWatchTick(w: KeyWatch): void {
	const { keys, file } = w.options;
	const state = stateOf(file);
	let read: boolean | undefined = state === LOCKED ? undefined : false;
	// Gone, or broken and still the same as at the last look: with the next start the node would know
	// nothing of a renewal, or not start at all.
	if (keys.ring.renewals.length > 0 && w.seen !== undefined && (state === "" || (state === w.seen && state === w.broken))) w.unwritten = true;
	if (state !== w.seen) {
		const first = w.seen === undefined;
		w.seen = state;
		w.broken = undefined;
		if (state !== LOCKED && (first || state !== "")) read = readNewer(w);
	}
	// never over a file that says something this node has not read
	if (w.unwritten && read !== undefined) writeRing(w);
	if (read) {
		w.options.changed();
		w.options.read?.();
	}
	const published = publishedOf(keys);
	if (published === w.published) return;
	w.published = published;
	w.options.names();
}

/** The ring has something new from elsewhere than the file: it is written, and what follows from it is done. */
export function keysChanged(w: KeyWatch): void {
	w.unwritten = true;
	w.options.changed();
	keyWatchTick(w);
}

/**
 * Takes over what the file says beyond the ring; true if there was something new, `undefined` if it
 * could not be read. A broken file is no reason to stop a running node; at the next start it would be.
 * Perhaps somebody is just copying it: it is only replaced if it has not changed by the next look. An
 * older one gets back what it does not know.
 */
function readNewer(w: KeyWatch): boolean | undefined {
	const { keys, file } = w.options;
	let from: KeyRing;
	try {
		from = loadKeyRing(file, keys.ring.start);
	} catch (e) {
		if (isAlligatorError(e)) w.broken = w.seen;
		else w.seen = LOCKED;
		return undefined;
	}
	const news = mergeKeyRing(keys.ring, from, keys.now(), w.options.firm?.());
	if (toHex(encodeKeyRing(from)) !== toHex(encodeKeyRing(keys.ring))) w.unwritten = true;
	return news;
}

function writeRing(w: KeyWatch): void {
	const { keys, file } = w.options;
	try {
		saveKeyRing(file, keys.ring);
		w.seen = stateOf(file);
		w.broken = undefined;
		w.unwritten = false;
	} catch {
		// with the next look; a secret of Kubernetes is never writable: then the ring stays in memory until the end
	}
}
