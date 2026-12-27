/**
 * What a node does on a network change (PLANUNG VM14, step 4f.7): a new own record with a
 * higher `seq`, a new check of the reachability at once (E1, its deadline back), pkarr
 * published again, the relays that wait for a reservation at once, the kept peers set up anew
 * next to their open connections (5.2 keeps the newer one), waiting times back (VM8) and hole
 * punching again (VM7). mDNS answers read the interfaces each time; peers asked by mDNS without
 * an answer are asked again at once (VM22). What is switched off stays quiet. Open connections
 * stay as long as they live; those over TCP from an address the machine no longer has end at once
 * (NW2), the keepalive would take a minute.
 *
 * Same in Go (`netchange.go`) and Rust (`netchange.rs`).
 */
import type { AdminState } from "./admin.ts";
import { monotonicNow } from "./clock.ts";
import { managerNetChanged, type Manager } from "./connmgr.ts";
import { renewOwnRecord, type Lookup } from "./lookup.ts";
import { createNetWatch, interfaceAddrs, NET_TICK_MS, netCheck, netLost, netSettled, ownAddr } from "./netwatch.ts";
import { localConn, relayedConn } from "./pool.ts";
import { closeRpc, type RpcConn } from "./rpc.ts";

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

/** The running watch of a node: `conn` takes each new connection, a second time without effect, `stop` ends it. */
export type NetWatcher = { conn: (c: RpcConn) => void; stop: () => void };

/**
 * Reads the interfaces every 5 s and acts on a change (`netwatch.ts`); `interfaces`, `ownAddr`, `tickMs`
 * and `clock` (the hold-off, default monotonic, CI13) for tests, `onChange` gets the parts
 * reached.
 */
export function startNetWatch(p: NetParts, o: { interfaces?: () => string[]; ownAddr?: (ip: string) => Promise<boolean>; tickMs?: number; clock?: () => number; onChange?: (done: string[]) => void } = {}): NetWatcher {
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
	// direct connections over the network; lost ones without $goaway may mean a change
	const open = new Set<RpcConn>();
	// Ends the connections from addresses that are gone. They count neither as open nor as lost
	// ones: the change is known already.
	const closeGone = async () => {
		const own = new Map<string, boolean>();
		for (const c of open) if (c.sc.socket.localAddress) own.set(c.sc.socket.localAddress, true);
		await Promise.all([...own.keys()].map(async (ip) => own.set(ip, await (o.ownAddr ?? ownAddr)(ip))));
		for (const c of [...open]) {
			if (own.get(c.sc.socket.localAddress ?? "") !== false) continue;
			open.delete(c);
			closeRpc(c);
		}
	};
	const check = async () => {
		if (stopped) return;
		const list = read();
		const settled = netSettled(w, list);
		const act = netCheck(w, list, clock());
		if (settled || act) await closeGone();
		if (act && !stopped) o.onChange?.(nodeNetChanged(p));
	};
	const t = setInterval(() => void check(), o.tickMs ?? NET_TICK_MS);
	t.unref();
	const conn = (c: RpcConn) => {
		if (localConn(c) || relayedConn(c) || c.closed || open.has(c)) return;
		open.add(c);
		void c.done.then(() => {
			if (!open.delete(c) || stopped || c.goawayRecv !== undefined || c.goawaySent !== undefined) return;
			if (netLost(w, clock(), open.size)) void check();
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
