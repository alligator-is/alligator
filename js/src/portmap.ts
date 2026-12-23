/**
 * Port mapping (SPEC 13.2, PLANUNG 67 step 4b.6, D7): with `"portMapping": true` the node asks
 * the router per UPnP-IGD for a TCP forwarding of its own port (external port = own port,
 * 1 h, renewed after 30 min, deleted at the end), with the own DHT also for one of its UDP port
 * (PLANUNG DU11). The external TCP address becomes a candidate
 * for the reachability check (E2); it is published only after the dialbacks. IPv4 only (J4).
 * The talk with the router is in `igd.ts`.
 */
import { findIgd, igdAddPort, igdDeletePort, igdExternalIp, type IgdGateway, type IgdProtocol, type IgdSearch } from "./igd.ts";
import { parseMultiaddr } from "./multiaddr.ts";

/** Lifetime of a forwarding (D7). */
export const PORT_MAP_LEASE_MS = 3_600_000;
/** Renew after this long. */
export const PORT_MAP_RENEW_MS = 1_800_000;
/** After a failure (no gateway, refused) try again after this long. */
export const PORT_MAP_RETRY_MS = 300_000;
/** Deadline for discovery and one request. */
export const PORT_MAP_TIMEOUT_MS = 5_000;

/** The running port mapping: the external TCP addresses as binary multiaddrs, and `stop`, which deletes the forwardings. */
export type PortMap = { mapped: () => Uint8Array[]; stop: () => Promise<void> };

/** Testing only: another place to search and shorter times. */
export type PortMapTest = { search?: IgdSearch; renewMs?: number; retryMs?: number; timeoutMs?: number };

/** A port to forward. */
type Port = { protocol: IgdProtocol; port: number };
/** Forwardings to delete at the end: the last gateway asked and the ports it may forward. */
type Held = { g: IgdGateway; ports: Set<Port> };

/**
 * Asks for a forwarding of each port; returns the external TCP addresses and whether any port was
 * forwarded. A port stays in `held` unless the gateway refused it: without an answer it may still
 * have made the forwarding.
 */
async function mapOnce({ g, ports: held }: Held, ports: Port[], deadline: () => AbortSignal): Promise<{ addrs: Uint8Array[]; any: boolean }> {
	const ip = await igdExternalIp(g, deadline()).catch(() => undefined);
	const addrs: Uint8Array[] = [];
	let any = false;
	for (const p of ports) {
		const signal = deadline();
		if (signal.aborted) break;
		held.add(p);
		const added = await igdAddPort(g, p.protocol, p.port, PORT_MAP_LEASE_MS / 1000, "alligator", signal).catch(() => undefined);
		if (added === false) held.delete(p);
		if (!added || !ip) continue;
		any = true;
		if (p.protocol === "TCP") addrs.push(parseMultiaddr(`/ip4/${ip}/tcp/${p.port}`));
	}
	return { addrs, any };
}

/** Keeps the forwardings of the TCP ports and, for the DHT, of the UDP ports until `stop`, which deletes them. */
export function startPortMap(tcp: number[], udp: number[] = []): PortMap {
	return portMapLoop(tcp, udp);
}

/** `startPortMap` with other places and times for tests. */
export function portMapLoop(tcp: number[], udp: number[], test: PortMapTest = {}): PortMap {
	const ports: Port[] = [...tcp.map((port) => ({ protocol: "TCP" as const, port })), ...udp.map((port) => ({ protocol: "UDP" as const, port }))];
	const timeoutMs = test.timeoutMs ?? PORT_MAP_TIMEOUT_MS;
	const stopping = new AbortController();
	const deadline = () => AbortSignal.any([stopping.signal, AbortSignal.timeout(timeoutMs)]);
	let addrs: Uint8Array[] = [];
	let gw: IgdGateway | undefined;
	let held: Held | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const round = async () => {
		let wait = test.retryMs ?? PORT_MAP_RETRY_MS;
		gw ??= await findIgd(deadline(), test.search);
		if (gw && !stopping.signal.aborted) {
			// found again: what it forwards stays; another gateway: the old one lets it run out
			held = { g: gw, ports: held?.g.control.href === gw.control.href ? held.ports : new Set() };
			const r = await mapOnce(held, ports, deadline);
			addrs = r.addrs;
			if (r.any) wait = test.renewMs ?? PORT_MAP_RENEW_MS;
			else gw = undefined; // look again next time
		}
		if (stopping.signal.aborted) return;
		timer = setTimeout(next, wait);
		timer.unref();
	};
	let running = Promise.resolve();
	const next = () => {
		running = round().catch(() => {});
	};
	next();
	return {
		mapped: () => addrs,
		stop: async () => {
			stopping.abort();
			clearTimeout(timer);
			await running;
			addrs = [];
			if (!held) return;
			const { g, ports: forwarded } = held;
			held = undefined;
			// one deadline for all, as in Go: `close` waits for this
			const end = AbortSignal.timeout(timeoutMs);
			for (const p of forwarded) await igdDeletePort(g, p.protocol, p.port, end).catch(() => {});
		},
	};
}
