/**
 * Reachability of the own node (SPEC 12.2, PLANUNG 67 step 4b.2, E1–E6): helpers are
 * connected peers that offer `node.nat.dialback`; three of them dial each candidate back,
 * the majority decides; only addresses that work stay in the own record.
 */
import { canonicalIp } from "./audit.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { addrScope } from "./lookup.ts";
import { findMethod } from "./manifest.ts";
import { ip6Text, multiaddrComponents } from "./multiaddr.ts";
import { socketMultiaddr } from "./nat.ts";
import { askObserved } from "./guests.ts";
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

/** A bound listening address. */
export type Bound = { host: string; port: number };

/**
 * Candidates (E2, PLANUNG J6): the public addresses of the record and every public IP the
 * helpers observed, with every own listening port of the same family; at most 8, without
 * duplicates. Entries of `observed` may be undefined (no answer).
 */
export function reachCandidates(record: Uint8Array[], observed: (Uint8Array | undefined)[], listen: Bound[]): Uint8Array[] {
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
		if (!o) continue;
		try {
			const [h] = multiaddrComponents(o);
			if (addrScope(o) !== "public" || (h?.name !== "ip4" && h?.name !== "ip6")) continue;
			const ip = h.name === "ip4" ? h.value.join(".") : (canonicalIp(ip6Text(h.value)) ?? ""); // ::ffff:a.b.c.d is IPv4
			for (const l of listen) if (l.host.includes(":") === ip.includes(":")) add(socketMultiaddr(ip, l.port));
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

/** Asks the helpers for the addresses they see (`node.nat.observed`); one entry per helper, undefined without an answer. */
export async function observedAddrs(helpers: RpcConn[]): Promise<(Uint8Array | undefined)[]> {
	const out: (Uint8Array | undefined)[] = [];
	for (const h of helpers) {
		try {
			const v = await askObserved(h, timeout());
			out.push(v instanceof Uint8Array ? v : undefined);
		} catch {
			out.push(undefined); // no answer
		}
	}
	return out;
}

/** The IP of an ip4/ip6 multiaddr as text. */
function ipOf(ma: Uint8Array | undefined): string | undefined {
	if (!ma) return undefined;
	try {
		const [h] = multiaddrComponents(ma);
		if (h?.name === "ip4") return h.value.join(".");
		if (h?.name === "ip6") return canonicalIp(ip6Text(h.value));
	} catch {
		// not readable
	}
	return undefined;
}

/**
 * The helpers (by index) that see the node from the IP of the candidate `ma`, at most 3
 * (PLANUNG J5): `node.nat.dialback` only tests that IP (12.2), the others would answer 403.
 */
export function helpersFor(observed: (Uint8Array | undefined)[], ma: Uint8Array): number[] {
	const ip = ipOf(ma);
	if (ip === undefined) return [];
	return observed.flatMap((o, i) => (ipOf(o) === ip ? [i] : [])).slice(0, REACH_HELPERS);
}

/** Peers whose handshake has arrived at a listener of this node since the question about a candidate; undefined: no check runs. */
export type Heard = { peers?: Set<string> };

/** A handshake has arrived at a listener: `NodeConfig.heard`. */
export const reachHeard = (h: Heard, peer: Uint8Array): void => void h.peers?.add(toHex(peer));

/**
 * Checks the candidates (E3, PLANUNG J5): each with up to three helpers that see the node from
 * its IP (`observed[i]` belongs to `helpers[i]`); with fewer than two such helpers the candidate
 * is not checked. With fewer than three helpers nothing is checked and the state is `unknown`.
 * A `true` counts only if the handshake of this helper has arrived here (`heard`): so two that lie
 * cannot tell a node behind NAT that it is public.
 */
export async function checkReach(helpers: RpcConn[], observed: (Uint8Array | undefined)[], candidates: Uint8Array[], heard: Heard): Promise<Reach> {
	const r: Reach = { state: "unknown", reachable: [], unreachable: [] };
	if (helpers.length < REACH_HELPERS) return r;
	let checked = 0;
	for (const ma of candidates) {
		const ask = helpersFor(observed, ma).flatMap((i) => (helpers[i] ? [helpers[i]] : []));
		if (ask.length < 2) continue;
		checked++;
		const came = (heard.peers = new Set());
		// errors do not count (E3)
		const answers = await Promise.all(ask.map((h) => invokeName(h, "node.nat.dialback", [ma], timeout()).catch(() => null)));
		delete heard.peers;
		const yes = answers.filter((a, i) => a === true && came.has(toHex(ask[i]!.peer!))).length;
		const no = answers.filter((a) => a === false).length;
		if (yes >= 2) r.reachable.push(ma);
		else if (no >= 2) r.unreachable.push(ma);
	}
	r.state = r.reachable.length > 0 ? "public" : checked > 0 && r.unreachable.length === checked ? "private" : "unknown";
	return r;
}

/** A running check of the reachability: `recheck` makes it due at once (network change, VM14). */
export type ReachLoop = { stop: () => void; recheck: () => void };

/**
 * Checks the reachability when it is due (E1) and reports the result (E4, E5): `conns`
 * gives the open connections, `done` gets the result.
 */
export function startReach(o: { conns: () => RpcConn[]; base: Uint8Array[]; listen: Bound[]; extra?: () => Uint8Array[]; heard: Heard; done: (r: Reach) => void }): ReachLoop {
	let last = 0;
	let state: ReachState | undefined;
	let busy = false;
	// a recheck during a check: one more right after it (its result is from before the change)
	let again = false;
	const tick = async () => {
		const wait = state === "unknown" ? REACH_RETRY_MS : REACH_EVERY_MS;
		const conns = o.conns();
		if (busy || (state && Date.now() - last < wait) || conns.length < REACH_HELPERS) return;
		busy = true;
		try {
			// every helper, so that each candidate finds those that see its IP (J5)
			const helpers = (await natHelpers(conns)).slice(0, REACH_MAX_CANDIDATES);
			if (helpers.length < REACH_HELPERS) return;
			const observed = await observedAddrs(helpers);
			// forwarded addresses are candidates too (D7)
			const r = await checkReach(helpers, observed, reachCandidates([...o.base, ...(o.extra?.() ?? [])], observed, o.listen), o.heard);
			o.done(r);
			last = Date.now();
			state = r.state;
		} finally {
			busy = false;
			if (again) {
				again = false;
				state = undefined;
				void tick().catch(() => {});
			}
		}
	};
	const t = setInterval(() => void tick().catch(() => {}), REACH_TICK_MS);
	t.unref();
	return {
		stop: () => clearInterval(t),
		// due at once and on every tick until a check has run (deadline back, E1)
		recheck: () => {
			state = undefined;
			if (busy) again = true;
			else void tick().catch(() => {});
		},
	};
}
