/**
 * Using relays (PLANUNG 67 step 4b.4, U1–U8): a node with `"relay": {"use": [...]}` holds a
 * reservation at each relay while it is not directly reachable, publishes the relay
 * addresses in its record and serves the accepted wishes like incoming connections. The
 * connection to the relay comes from the connection manager (PLANUNG 4f.5): an open one of
 * the pool or a new one at the relay's address.
 */
import { withJitter } from "./dial-limits.ts";
import type { Server } from "node:net";
import type { AdminState } from "./admin.ts";
import type { PeerId } from "./identity.ts";
import { setAnnounce, type Lookup } from "./lookup.ts";
import { relayBase } from "./multiaddr.ts";
import { REACH_TICK_MS } from "./reach.ts";
import { relayListen } from "./relay.ts";
import type { RpcConn } from "./rpc.ts";

/** Waiting after a failed reservation, doubling up to the maximum (U4). */
export const RELAY_RETRY_MIN_MS = 10_000;
/** Longest wait between two reservation attempts at a relay (5 min). */
export const RELAY_RETRY_MAX_MS = 300_000;
/** The most addresses of the own record (SPEC 2). */
export const RECORD_MAX_ADDRS = 16;

/**
 * What goes into the own record (E4, U6): the direct addresses after the last check, then
 * the relays with a reservation. With `announce` in node.json it stays (`fixed`).
 */
export type OwnRecord = { admin: AdminState; lookup: Lookup; base: Uint8Array[]; direct: Uint8Array[]; fixed: boolean; relays: Uint8Array[] };

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/** Sets the own record and the addresses of `admin.status` anew. */
export function publishRecord(r: OwnRecord): void {
	let rec = r.base;
	if (!r.fixed) {
		rec = [...r.direct];
		r.admin.relays.forEach((x, i) => {
			const a = r.relays[i]!;
			if (x.reserved && rec.length < RECORD_MAX_ADDRS && !rec.some((b) => same(a, b))) rec.push(a);
		});
		setAnnounce(r.lookup, rec);
	}
	r.admin.reach = { state: r.admin.reach.state, addrs: rec };
}

function setReserved(r: OwnRecord, i: number, on: boolean): void {
	if (r.admin.relays[i]!.reserved === on) return;
	r.admin.relays[i]!.reserved = on;
	publishRecord(r);
}

/** Running reservations: `wake` ends the waiting of every relay at once, with the shortest wait again (VM14). */
export type RelayLoops = { stop: () => void; wake: () => void };

/**
 * Holds a reservation at every relay of `record.relays` while the node is not directly
 * reachable (U3, U4) and hands the accepted wishes to `server` (U5).
 */
export function startRelays(o: {
	record: OwnRecord;
	server: Server;
	/**
	 * The connection to the relay from the connection manager (`managerRelay`): `release`
	 * when the reservation ends; a connection opened for it then closes gently.
	 */
	connect: (base: Uint8Array, relay: PeerId, signal: AbortSignal) => Promise<{ conn: RpcConn; release: () => void }>;
	/** Random numbers for the ±20 % of the waiting times (PLANUNG VM8, VM20); default `Math.random`. */
	random?: () => number;
}): RelayLoops {
	const r = o.record;
	let stopped = false;
	const running = new Set<AbortController>();
	const isPublic = (): boolean => r.admin.reach.state === "public";
	// waiting loops; `wake` resolves them early (VM14)
	const sleepers = new Set<() => void>();
	let woken = 0;
	const sleep = (ms: number): Promise<void> =>
		new Promise((res) => {
			const done = () => {
				clearTimeout(t);
				sleepers.delete(done);
				res();
			};
			const t = setTimeout(done, ms);
			t.unref();
			sleepers.add(done);
		});
	const loop = async (i: number): Promise<void> => {
		const rb = relayBase(r.relays[i]!);
		if (!rb) return;
		let wait = RELAY_RETRY_MIN_MS;
		let seen = woken;
		while (!stopped) {
			if (seen !== woken) {
				seen = woken;
				wait = RELAY_RETRY_MIN_MS; // a network change: waiting times back (VM14)
			}
			if (isPublic()) {
				await sleep(REACH_TICK_MS);
				continue;
			}
			const ac = new AbortController();
			running.add(ac);
			let renew = false;
			try {
				const { conn, release } = await o.connect(rb.base, rb.relay, ac.signal);
				// directly reachable: no relay needed (U3)
				const t = setInterval(() => isPublic() && ac.abort(), REACH_TICK_MS);
				t.unref();
				// the connection goes away (e.g. a duplicate after 5.2): reserve again on the
				// preferred one at once, new wishes over the old one would get 421
				let moved = false;
				void conn.away.then(() => {
					moved = true;
					ac.abort();
				});
				try {
					await relayListen(conn, o.server, ac.signal, () => setReserved(r, i, true));
					renew = r.admin.relays[i]!.reserved && !ac.signal.aborted;
				} catch {
					// error or abort: wait below
				} finally {
					clearInterval(t);
					renew ||= moved && r.admin.relays[i]!.reserved;
					setReserved(r, i, false);
					// gently, and only one opened for it: connections dialed over it may still run (VM6c)
					release();
				}
			} catch {
				// relay not reachable
			}
			running.delete(ac);
			if (stopped) return;
			if (renew) {
				wait = RELAY_RETRY_MIN_MS;
				continue;
			}
			await sleep(withJitter(wait, o.random ?? Math.random)); // 10 s to 5 min, ±20 % (VM8)
			wait = Math.min(wait * 2, RELAY_RETRY_MAX_MS);
		}
	};
	r.admin.relays.forEach((_, i) => void loop(i));
	return {
		stop: () => {
			stopped = true;
			for (const ac of running) ac.abort();
			for (const s of [...sleepers]) s();
		},
		wake: () => {
			woken++;
			for (const s of [...sleepers]) s();
		},
	};
}
