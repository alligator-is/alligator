/**
 * Using relays (PLANUNG 67 step 4b.4, U1–U8): a node with `"relay": {"use": [...]}` holds a
 * reservation at each relay while it is not directly reachable, publishes the relay
 * addresses in its record and serves the accepted wishes like incoming connections.
 */
import { withJitter } from "./dial-limits.ts";
import type { Server } from "node:net";
import { tokenRefsOf } from "./access.ts";
import { trackConn, type AdminState } from "./admin.ts";
import type { TokenBundle } from "./authorizer.ts";
import { setAnnounce, type Lookup } from "./lookup.ts";
import { relayBase } from "./multiaddr.ts";
import { dialAddress } from "./dial.ts";
import type { ProxySetting } from "./proxy.ts";
import type { HandshakeConfig } from "./noise.ts";
import { REACH_TICK_MS } from "./reach.ts";
import { relayListen } from "./relay.ts";
import { GOAWAY, goawayRpc, serveRpc, type RpcConfig, type RpcConn, type Service } from "./rpc.ts";
import { connectHello } from "./transport.ts";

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

/**
 * Holds a reservation at every relay of `record.relays` while the node is not directly
 * reachable (U3, U4) and hands the accepted wishes to `server` (U5). Returns a function
 * that stops it.
 */
export function startRelays(o: {
	record: OwnRecord;
	service: Service;
	server: Server;
	handshake: HandshakeConfig;
	features: bigint;
	/** The own tokens for the connection to a relay (8.7, PLANUNG EL26). */
	tokens: (peer: Uint8Array) => TokenBundle[];
	rpc: () => RpcConfig;
	track: (c: RpcConn) => void;
	/** `proxy` from node.json for the connection to the relay (3.1). */
	proxy?: ProxySetting;
	/** Random numbers for the ±20 % of the waiting times (PLANUNG VM8, VM20); default `Math.random`. */
	random?: () => number;
}): () => void {
	const r = o.record;
	let stopped = false;
	const running = new Set<AbortController>();
	const isPublic = (): boolean => r.admin.reach.state === "public";
	const sleep = (ms: number): Promise<void> =>
		new Promise((res) => {
			const t = setTimeout(res, ms);
			t.unref();
		});
	const loop = async (i: number): Promise<void> => {
		const rb = relayBase(r.relays[i]!);
		if (!rb) return;
		let wait = RELAY_RETRY_MIN_MS;
		while (!stopped) {
			if (isPublic()) {
				await sleep(REACH_TICK_MS);
				continue;
			}
			const ac = new AbortController();
			running.add(ac);
			let renew = false;
			try {
				const hello = { features: o.features, tokenRefs: tokenRefsOf(o.tokens(rb.relay)), manifestHash: o.service.manifestHash };
				const sc = await connectHello(dialAddress(rb.base, o.proxy), { ...o.handshake, remote: rb.relay }, hello, undefined, ac.signal);
				const conn = serveRpc(sc, o.service, o.rpc());
				trackConn(r.admin, conn, "out");
				o.track(conn);
				// directly reachable: no relay needed (U3)
				const t = setInterval(() => isPublic() && ac.abort(), REACH_TICK_MS);
				t.unref();
				try {
					await relayListen(conn, o.server, ac.signal, () => setReserved(r, i, true));
					renew = r.admin.relays[i]!.reserved && !ac.signal.aborted;
				} catch {
					// error or abort: wait below
				} finally {
					clearInterval(t);
					setReserved(r, i, false);
					// gently: connections dialed over it may still run (VM6c)
					void goawayRpc(conn, GOAWAY.end);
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
	return () => {
		stopped = true;
		for (const ac of running) ac.abort();
	};
}
