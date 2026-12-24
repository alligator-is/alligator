/**
 * Sends one recorded packet of the own DHT to every server, with the sender address of somebody
 * else (PLANUNG 69 step 4d.6, DU14). Started by dht-measure.ts in a namespace that has this address
 * itself, but to which no route leads.
 *
 *   node dht-replay.ts <appKey> <sender IP> <ip>:<port> [<ip>:<port>]…
 *
 * The packet is a `find_node` of a server, sent twice to everyone. Prints {"packets", "bytes"} as
 * on the wire, with 28 bytes of headers each.
 */
import { createSocket } from "node:dgram";
import { encodeDhtRequest, sealDhtPacket } from "../js/src/dht-message.ts";
import { dhtPacketKey } from "../js/src/dht-entry.ts";
import { createIdentity } from "../js/src/identity.ts";
import { netKey } from "../js/src/mdns.ts";

const [appKey, ip, ...servers] = process.argv.slice(2);
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const sender = { peerId: createIdentity(random(32), "classic").peerId, tcpPort: 4100 };
const request = encodeDhtRequest({ txid: random(8), t: Math.floor(Date.now() / 1000), query: { kind: "find_node", target: random(32) }, sender });
const packet = sealDhtPacket(dhtPacketKey(netKey(appKey!)), request, random(12));

const socket = createSocket("udp4");
await new Promise<void>((r) => socket.bind(4100, ip, r));
for (const round of [1, 2])
	for (const s of servers) {
		const [host, port] = s.split(":");
		await new Promise<void>((resolve, reject) => socket.send(packet, Number(port), host, (e) => (e ? reject(new Error(`round ${round}: ${e.message}`)) : resolve())));
	}
socket.close();
const packets = 2 * servers.length;
console.log(JSON.stringify({ packets, bytes: packets * (packet.length + 28) }));
