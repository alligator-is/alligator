/**
 * What a node does on a network change (PLANUNG VM14, step 4f.7): a new own record with a
 * higher `seq`, a new check of the reachability at once (E1, its deadline back), pkarr
 * published again, the relays that wait for a reservation at once, the kept peers set up anew
 * next to their open connections (5.2 keeps the newer one), waiting times back (VM8) and hole
 * punching again (VM7). mDNS answers read the interfaces each time; peers asked by mDNS without
 * an answer are asked again at once (VM22). What is switched off stays quiet. Open connections
 * stay as long as they live.
 *
 * Same in Go (`netchange.go`) and Rust (`netchange.rs`).
 */
import type { AdminState } from "./admin.ts";
import { monotonicNow } from "./clock.ts";
import { managerNetChanged, type Manager } from "./connmgr.ts";
import { renewOwnRecord, type Lookup } from "./lookup.ts";
import { createNetWatch, interfaceAddrs, NET_TICK_MS, netCheck, netLost } from "./netwatch.ts";
import { localConn, relayedConn } from "./pool.ts";
import type { RpcConn } from "./rpc.ts";

/** The parts of a node that a network change reaches; a missing one is switched off. */
export type NetParts = {
	mgr: Manager;
	lookup: Lookup;
	admin: AdminState;
	now: () => number;
	reach: { recheck: () => void };
	/** publishes the own pkarr record (only with `pkarr` in node.json) */
	pkarr?: () => Promise<unknown>;
	/** mDNS answers on (they read the interfaces with each answer) */
	mdns?: boolean;
	/** peers asked by mDNS without an answer (VM22): asked again at once after a change */
	mdnsQuiet?: Map<string, number>;
	/** the reservations at relays (only with `relay.use`) */
	relays?: { wake: () => void };
};

/** Acts on a network change; returns the parts it reached, in this order. */
export function nodeNetChanged(p: NetParts): string[] {
	const done = ["record"];
	renewOwnRecord(p.lookup, p.now());
	// public before may be private now: unknown until the new check, relays reserve meanwhile
	p.admin.reach = { state: "unknown", addrs: p.admin.reach.addrs };
	p.reach.recheck();
	done.push("reach");
	if (p.pkarr) {
		void p.pkarr().catch(() => {});
		done.push("pkarr");
	}
	p.mdnsQuiet?.clear();
	if (p.mdns || p.mdnsQuiet) done.push("mdns");
	if (p.relays) {
		p.relays.wake();
		done.push("relays");
	}
	return [...done, ...managerNetChanged(p.mgr)];
}

/** The running watch of a node: `conn` takes each new connection (for lost ones), `stop` ends it. */
export type NetWatcher = { conn: (c: RpcConn) => void; stop: () => void };

/**
 * Reads the interfaces every 30 s and acts on a change (`netwatch.ts`); `interfaces`, `tickMs`
 * and `clock` (the hold-off, default monotonic, CI13) for tests, `onChange` gets the parts
 * reached.
 */
export function startNetWatch(p: NetParts, o: { interfaces?: () => string[]; tickMs?: number; clock?: () => number; onChange?: (done: string[]) => void } = {}): NetWatcher {
	const clock = o.clock ?? monotonicNow;
	const read = () => {
		try {
			return (o.interfaces ?? interfaceAddrs)();
		} catch {
			return w.last; // not readable: no change
		}
	};
	const w = createNetWatch([]);
	w.last = read();
	let stopped = false;
	const check = () => {
		if (stopped || !netCheck(w, read(), clock())) return;
		o.onChange?.(nodeNetChanged(p));
	};
	const t = setInterval(check, o.tickMs ?? NET_TICK_MS);
	t.unref();
	// direct connections over the network; lost ones without $goaway may mean a change
	let open = 0;
	const conn = (c: RpcConn) => {
		if (localConn(c) || relayedConn(c)) return;
		open++;
		void c.done.then(() => {
			open--;
			if (stopped || c.goawayRecv !== undefined || c.goawaySent !== undefined) return;
			if (netLost(w, clock(), open)) check();
		});
	};
	return {
		conn,
		stop: () => {
			stopped = true;
			clearInterval(t);
		},
	};
}
