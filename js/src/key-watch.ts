/**
 * What changes with the keys of a running node (SPEC 2.6): somebody has put a newer `renewals.key`
 * next to node.json, the time of a switch comes near, or a peer is excluded. Same behaviour as
 * go/key_watch.go and rust/src/key_watch.rs.
 */
import { statSync } from "node:fs";
import { toHex } from "./bytes.ts";
import { announceKeys, type NodeKeys, SWITCH_AHEAD_MS } from "./node-keys.ts";
import { encodeKeyRing, type KeyRing, loadKeyRing, saveKeyRing, takeRenewal } from "./renewals.ts";

/** How often a node looks at `renewals.key` and at the time (ms). */
export const KEY_WATCH_MS = 10_000;

export type KeyWatchOptions = {
	keys: NodeKeys;
	/** Path of `renewals.key`. */
	file: string;
	/** The ring says something new: whoever is excluded now has to go. */
	changed: () => void;
	/** The network keys under which the node publishes are others than before. */
	names: () => void;
	/** Tests: another time than `KEY_WATCH_MS`. */
	tickMs?: number;
};

/** The watch of a running node; `stopKeyWatch` ends it. */
export type KeyWatch = {
	options: KeyWatchOptions;
	/** State of the file when it was read or written last. */
	seen: string;
	/** What `names` was called for last. */
	published: string;
	timer: NodeJS.Timeout;
};

function stateOf(file: string): string {
	try {
		const s = statSync(file);
		return `${s.mtimeMs} ${s.size} ${s.ino}`;
	} catch {
		// missing, or not readable at this moment, e.g. while somebody replaces it: next time
		return "";
	}
}

const publishedOf = (k: NodeKeys) => announceKeys(k, 0, SWITCH_AHEAD_MS).map(toHex).join();

/** Starts to look. The first look reads the file in any case: it may be another one than when the node loaded it. */
export function startKeyWatch(options: KeyWatchOptions): KeyWatch {
	const w: KeyWatch = {
		options,
		seen: "",
		published: publishedOf(options.keys),
		timer: setInterval(() => keyWatchTick(w), options.tickMs ?? KEY_WATCH_MS),
	};
	w.timer.unref();
	return w;
}

export const stopKeyWatch = (w: KeyWatch): void => clearInterval(w.timer);

/** Looks now: reads the file if it is another one, and tells what has changed. */
export function keyWatchTick(w: KeyWatch): void {
	const { keys, file } = w.options;
	const state = stateOf(file);
	if (state !== w.seen) {
		w.seen = state;
		if (state !== "") readNewer(w);
	}
	const published = publishedOf(keys);
	if (published === w.published) return;
	w.published = published;
	w.options.names();
}

/** The ring has something new from elsewhere than the file: it is written, and what follows from it is done. */
export function keysChanged(w: KeyWatch): void {
	writeRing(w);
	w.options.changed();
	keyWatchTick(w);
}

/**
 * Takes over what the file says beyond the ring. A broken file is no reason to stop a running
 * node; at the next start it would be. An older one gets back what it does not know.
 */
function readNewer(w: KeyWatch): void {
	const { keys, file } = w.options;
	let from: KeyRing;
	try {
		from = loadKeyRing(file, keys.ring.start);
	} catch {
		return;
	}
	const news = mergeKeyRing(keys.ring, from, keys.now());
	if (toHex(encodeKeyRing(from)) !== toHex(encodeKeyRing(keys.ring))) writeRing(w);
	if (news) w.options.changed();
}

/** Adds the renewals of another ring of the same network; true if there was something new. Whoever may write the file is trusted, as at the start. */
export function mergeKeyRing(ring: KeyRing, from: KeyRing, now: number): boolean {
	const raw = [from.start, ...from.keys.values()];
	return from.renewals.map((x) => takeRenewal(ring, x.entry, raw, now, () => true)).includes("ok");
}

function writeRing(w: KeyWatch): void {
	const { keys, file } = w.options;
	try {
		saveKeyRing(file, keys.ring);
		w.seen = stateOf(file);
	} catch {
		// not writable, e.g. a secret of Kubernetes: the ring stays in memory until the end
	}
}
