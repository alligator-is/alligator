/**
 * The own DHT of a running node (SPEC 2.3, 11.4, PLANUNG DH2, DH3): what `"dht"` in node.json
 * means for the UDP service in `dht-service.ts`: role, addresses, port and limits. Part of
 * `run.ts`. Same rules as go/dht_node.go and rust/src/dht_node.rs.
 */
import type { NodeConfigFile } from "./config.ts";
import { dhtListenIps, startDht, type DhtService } from "./dht-service.ts";
import { alligatorError } from "./errors.ts";
import type { Identity } from "./identity.ts";
import { netKey } from "./mdns.ts";

/**
 * Starts the DHT of the node: `bound` are its TCP addresses (not WebSocket), `reach` its
 * reachability (13.2). Undefined with `"dht": false`: then there is no UDP socket.
 *
 * - `client`: any port. `server` and `auto`: `port`, by default the number of the first TCP
 *   address; if that one is not available for UDP, any (`portTaken`).
 * - `auto` is server while the node is reachable from outside, with `"scope": "lan"` always. It
 *   keeps its port in both roles. Without a port it stays client.
 */
export async function startNodeDht(c: NodeConfigFile, identity: Identity, bound: { host: string; port: number }[], reach: () => string): Promise<DhtService | undefined> {
	const d = c.dht;
	if (!d.on) return undefined;
	if (d.verify) throw alligatorError("config", 'DHT: "dht.verify" is not available yet; without it the node would take contacts that have shown no token');
	const port = d.mode === "client" ? 0 : (d.port ?? bound[0]?.port ?? 0);
	if (d.mode === "server" && port === 0) throw alligatorError("config", 'DHT: a server needs a UDP port: set "dht.port" or a TCP address in "listen"');
	const always = d.mode === "server" || d.scope === "lan";
	return startDht({
		identity,
		kNet: netKey(c.appKey),
		ips: dhtListenIps(bound.map((b) => b.host)),
		port,
		orAnyPort: d.port === null,
		server: () => port !== 0 && (always || reach() === "public"),
		tcpPort: bound[0]?.port ?? null,
		scope: d.scope,
		perSubnet: d.perSubnet,
		limits: { requestsPerIp: c.limits.dhtRequestsPerIp, storesPerIp: c.limits.dhtStoresPerIp, entries: c.limits.dhtEntries },
	});
}
