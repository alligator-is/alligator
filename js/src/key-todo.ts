/**
 * `renewals.todo` next to node.json (SPEC 2.6, 11.4): whether this node came into the network as a
 * guest or is one that never becomes a guest, and whom it is to exclude or has excluded. Same bytes
 * as go/key_todo.go and rust/src/key_todo.rs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { equalBytes } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { MAX_RENEWAL_MARKS, writePrivate } from "./renewals.ts";

export const KEY_TODO_FILE = "renewals.todo";

/**
 * A peer to exclude or excluded by this node: `wait` with the next renewal, `soon` one of the own
 * devices is lost, `done` it is excluded and only its peer ID is kept, because the renewal has a hash.
 */
export type KeyTodoState = "wait" | "soon" | "done";
const STATES: KeyTodoState[] = ["wait", "soon", "done"];
export type KeyTodoPeer = { peer: PeerId; since: number; state: KeyTodoState };
export type KeyTodo = {
	/** Somebody else renews the key: this node or the device that brought it in was invited. */
	guest: boolean;
	/**
	 * This node never becomes a guest: others came into the network through it, or it has own devices.
	 * It is written down, because the records that showed it can go (revoked, expired, deleted). Never
	 * together with `guest`.
	 */
	founder: boolean;
	/** In the order they came, no peer twice. */
	peers: KeyTodoPeer[];
};

/** `[2, guest, founder, [* [peer-id, since, state]]]` (appendix C). */
export function encodeKeyTodo(t: KeyTodo): Uint8Array {
	return encodeValue([2, t.guest, t.founder, t.peers.map((p) => [p.peer, p.since, STATES.indexOf(p.state)])]);
}

/** Reads the content of `renewals.todo`, also the form before 0.163 (`[1, guest, peers]`); throws if it is broken. */
export function decodeKeyTodo(b: Uint8Array): KeyTodo {
	const bad = () => new Error(`${KEY_TODO_FILE} is broken`);
	let v: Value;
	try {
		v = decodeValue(b);
	} catch {
		throw bad();
	}
	if (!Array.isArray(v) || !((v[0] === 1 && v.length === 3) || (v[0] === 2 && v.length === 4))) throw bad();
	const [guest, founder, peers] = v[0] === 1 ? [v[1], false, v[2]] : [v[1], v[2], v[3]];
	if (typeof guest !== "boolean" || typeof founder !== "boolean" || (guest && founder) || !Array.isArray(peers) || peers.length > MAX_RENEWAL_MARKS) throw bad();
	const t: KeyTodo = { guest, founder, peers: [] };
	for (const x of peers) {
		const [peer, since, state] = Array.isArray(x) && x.length === 3 ? x : [];
		if (!(peer instanceof Uint8Array) || typeof since !== "number" || !Number.isSafeInteger(since) || since < 0 || typeof state !== "number" || !STATES[state]) throw bad();
		try {
			t.peers.push({ peer: parsePeerId(peer), since, state: STATES[state] });
		} catch {
			throw bad();
		}
	}
	return t;
}

/** The file in the folder of node.json; without one nobody is waiting, and what the node is has to be settled (`noteRole`). */
export function loadKeyTodo(dir: string): KeyTodo {
	let b: Uint8Array;
	try {
		b = new Uint8Array(readFileSync(join(dir, KEY_TODO_FILE)));
	} catch (e) {
		if ((e as { code?: string }).code === "ENOENT") return { guest: false, founder: false, peers: [] };
		throw e;
	}
	return decodeKeyTodo(b);
}

export const saveKeyTodo = (dir: string, t: KeyTodo): void => writePrivate(join(dir, KEY_TODO_FILE), encodeKeyTodo(t));

/**
 * From now on this node never becomes a guest (2.6): somebody redeemed an invitation of it, or it got
 * an own device. Nothing changes for a guest.
 */
export function noteFounder(dir: string, t: KeyTodo): void {
	if (t.guest || t.founder) return;
	t.founder = true;
	saveKeyTodo(dir, t);
}

/** Enters a peer or changes its entry; the oldest `done` ones go first when there are too many. */
export function putKeyTodo(t: KeyTodo, p: KeyTodoPeer): void {
	const i = t.peers.findIndex((x) => equalBytes(x.peer, p.peer));
	if (i >= 0) t.peers.splice(i, 1);
	t.peers.push({ ...p, peer: p.peer.slice() });
	while (t.peers.length > MAX_RENEWAL_MARKS) {
		const j = t.peers.findIndex((x) => x.state === "done");
		t.peers.splice(Math.max(j, 0), 1);
	}
}

/** Takes a peer out; `false` if it was not there. */
export function dropKeyTodo(t: KeyTodo, peer: PeerId): boolean {
	const i = t.peers.findIndex((x) => equalBytes(x.peer, peer));
	if (i >= 0) t.peers.splice(i, 1);
	return i >= 0;
}
