/**
 * Reachability of the own node (SPEC 13.2, PLANUNG 67 step 4b.2, E1–E6): helpers are
 * connected peers that offer `node.nat.dialback`; three of them dial each candidate back,
 * the majority decides; only addresses that work stay in the own record.
 */
import { equalBytes } from "./bytes.ts";
import { addrScope } from "./lookup.ts";
import { findMethod } from "./manifest.ts";
import { ip6Text, multiaddrComponents } from "./multiaddr.ts";
import { socketMultiaddr } from "./nat.ts";
import { invokeName, remoteManifest, type RpcConn } from "./rpc.ts";

/** Helpers that answer per candidate; two equal answers decide (E3). */
export const REACH_HELPERS = 3;
/** Deadline for one `node.nat.dialback` (E3). */
export const REACH_CALL_TIMEOUT_MS = 10_000;
/** At most this many candidates (E2). */
export const REACH_MAX_CANDIDATES = 8;
/** A new check after this long, after `unknown` already after REACH_RETRY_MS (E1). */
export const REACH_EVERY_MS = 30 * 60_000;
export const REACH_RETRY_MS = 5 * 60_000;
/** How often the node looks whether a check is due (no traffic, E1). */
export const REACH_TICK_MS = 30_000;

export type ReachState = "public" | "private" | "unknown";
/** Result of a check (E3). */
export type Reach = { state: ReachState; reachable: Uint8Array[]; unreachable: Uint8Array[] };

const has = (list: Uint8Array[], a: Uint8Array) => list.some((x) => equalBytes(x, a));
const timeout = () => AbortSignal.timeout(REACH_CALL_TIMEOUT_MS);

/** Connected peers that offer `node.nat.dialback`, one per peer ID (E1). */
export async function natHelpers(conns: RpcConn[]): Promise<RpcConn[]> {
	const out: RpcConn[] = [];
	for (const c of conns) {
		if (!c.peer || c.closed || out.some((h) => h.peer && equalBytes(h.peer, c.peer!))) continue;
		try {
			if (findMethod(await remoteManifest(c, timeout()), "node.nat.dialback")) out.push(c);
		} catch {
			// no manifest: no helper
		}
	}
	return out;
}

/**
 * Candidates (E2): the public addresses of the record and every public IP the helpers
 * observed, with every own TCP port; at most 8, without duplicates.
 */
export function reachCandidates(record: Uint8Array[], observed: Uint8Array[], ports: number[]): Uint8Array[] {
	const out: Uint8Array[] = [];
	const add = (a: Uint8Array) => {
		if (!has(out, a) && out.length < REACH_MAX_CANDIDATES) out.push(a);
	};
	for (const a of record) {
		try {
			if (addrScope(a) === "public" && multiaddrComponents(a)[1]?.name === "tcp") add(a);
		} catch {
			// not readable: no candidate
		}
	}
	for (const o of observed) {
		try {
			const [h] = multiaddrComponents(o);
			if (addrScope(o) !== "public" || (h?.name !== "ip4" && h?.name !== "ip6")) continue;
			const ip = h.name === "ip4" ? h.value.join(".") : ip6Text(h.value);
			for (const p of ports) add(socketMultiaddr(ip, p));
		} catch {
			// not readable: skipped
		}
	}
	return out;
}

/** Addresses of the own record after a check (E4): without the unreachable ones, plus reachable candidates; at most 16 (9.2). */
export function reachRecord(record: Uint8Array[], r: Reach): Uint8Array[] {
	const out = record.filter((a) => !has(r.unreachable, a));
	for (const a of r.reachable) if (!has(out, a)) out.push(a);
	return out.slice(0, 16);
}

/** Asks the helpers for the addresses they see (`node.nat.observed`). */
export async function observedAddrs(helpers: RpcConn[]): Promise<Uint8Array[]> {
	const out: Uint8Array[] = [];
	for (const h of helpers) {
		try {
			const v = await invokeName(h, "node.nat.observed", [], timeout());
			if (v instanceof Uint8Array) out.push(v);
		} catch {
			// no answer: skipped
		}
	}
	return out;
}

/** Checks the candidates with three helpers each (E3). With fewer than three helpers nothing is checked and the state is `unknown`. */
export async function checkReach(helpers: RpcConn[], candidates: Uint8Array[]): Promise<Reach> {
	const r: Reach = { state: "unknown", reachable: [], unreachable: [] };
	if (helpers.length < REACH_HELPERS) return r;
	for (const ma of candidates) {
		// errors do not count (E3)
		const answers = await Promise.all(helpers.slice(0, REACH_HELPERS).map((h) => invokeName(h, "node.nat.dialback", [ma], timeout()).catch(() => null)));
		const yes = answers.filter((a) => a === true).length;
		const no = answers.filter((a) => a === false).length;
		if (yes >= 2) r.reachable.push(ma);
		else if (no >= 2) r.unreachable.push(ma);
	}
	r.state = r.reachable.length > 0 ? "public" : candidates.length > 0 && r.unreachable.length === candidates.length ? "private" : "unknown";
	return r;
}

/**
 * Checks the reachability when it is due (E1) and reports the result (E4, E5): `conns`
 * gives the open connections, `done` gets the result. Returns a function that stops it.
 */
export function startReach(o: { conns: () => RpcConn[]; base: Uint8Array[]; ports: number[]; extra?: () => Uint8Array[]; done: (r: Reach) => void }): () => void {
	let last = 0;
	let state: ReachState | undefined;
	let busy = false;
	const tick = async () => {
		const wait = state === "unknown" ? REACH_RETRY_MS : REACH_EVERY_MS;
		const conns = o.conns();
		if (busy || (state && Date.now() - last < wait) || conns.length < REACH_HELPERS) return;
		busy = true;
		try {
			const helpers = await natHelpers(conns);
			if (helpers.length < REACH_HELPERS) return;
			const observed = await observedAddrs(helpers.slice(0, REACH_HELPERS));
			// forwarded addresses are candidates too (D7)
			const r = await checkReach(helpers, reachCandidates([...o.base, ...(o.extra?.() ?? [])], observed, o.ports));
			o.done(r);
			last = Date.now();
			state = r.state;
		} finally {
			busy = false;
		}
	};
	const t = setInterval(() => void tick().catch(() => {}), REACH_TICK_MS);
	t.unref();
	return () => clearInterval(t);
}
