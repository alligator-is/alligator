/**
 * Port mapping (SPEC 13.2, PLANUNG 67 step 4b.6, D7): with `"portMapping": true` the node asks
 * the router per UPnP-IGD for a TCP forwarding of its own port (external port = own port,
 * 1 h, renewed after 30 min, deleted at the end). The external address becomes a candidate
 * for the reachability check (E2); it is published only after the dialbacks.
 */
import { upnpNat, type Gateway } from "@achingbrain/nat-port-mapper";
import { isIPv4 } from "node:net";
import { parseMultiaddr } from "./multiaddr.ts";

/** Lifetime of a forwarding (D7). */
export const PORT_MAP_LEASE_MS = 3_600_000;
/** Renew after this long. */
export const PORT_MAP_RENEW_MS = 1_800_000;
/** After a failure (no gateway, refused) try again after this long. */
export const PORT_MAP_RETRY_MS = 300_000;
/** Deadline for discovery and one request. */
export const PORT_MAP_TIMEOUT_MS = 5_000;

async function findGateway(): Promise<Gateway | undefined> {
	try {
		for await (const g of upnpNat({ autoRefresh: false }).findGateways({ signal: AbortSignal.timeout(PORT_MAP_TIMEOUT_MS) })) return g;
	} catch {
		// no gateway in time
	}
	return undefined;
}

/** Asks for a forwarding of each port; returns the external addresses. */
async function mapOnce(g: Gateway, ports: number[]): Promise<Uint8Array[]> {
	const out: Uint8Array[] = [];
	for (const port of ports) {
		try {
			for await (const m of g.mapAll(port, {
				externalPort: port,
				protocol: "TCP",
				ttl: PORT_MAP_LEASE_MS,
				autoRefresh: false,
				description: "alligator",
				signal: AbortSignal.timeout(PORT_MAP_TIMEOUT_MS),
			})) {
				const host = m.externalHost.replace(/^::ffff:/, "");
				out.push(parseMultiaddr(`/${isIPv4(host) ? "ip4" : "ip6"}/${host}/tcp/${m.externalPort}`));
				break;
			}
		} catch {
			// refused or no answer: not a candidate
		}
	}
	return out;
}

/** Keeps the forwardings until `stop`, which deletes them. */
export function startPortMap(ports: number[]): { mapped: () => Uint8Array[]; stop: () => Promise<void> } {
	let addrs: Uint8Array[] = [];
	let gw: Gateway | undefined;
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const round = async () => {
		let wait = PORT_MAP_RETRY_MS;
		gw ??= await findGateway();
		if (gw && !stopped) {
			addrs = await mapOnce(gw, ports);
			if (addrs.length > 0) wait = PORT_MAP_RENEW_MS;
			else gw = undefined; // look again next time
		}
		if (!stopped) {
			timer = setTimeout(() => void round().catch(() => {}), wait);
			timer.unref();
		}
	};
	void round().catch(() => {});
	return {
		mapped: () => addrs,
		stop: async () => {
			stopped = true;
			if (timer) clearTimeout(timer);
			addrs = [];
			await gw?.stop({ signal: AbortSignal.timeout(2 * PORT_MAP_TIMEOUT_MS) }).catch(() => {});
		},
	};
}
