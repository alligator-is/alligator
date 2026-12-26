/**
 * Attackers of the own DHT (PLANUNG 69 step 4d.6): nodes with the `appKey` whose IDs lie nearest to
 * the target of one peer. Started by dht-net.ts in the namespace `evil`, one IP each. With `spread`
 * there are ten more for each honest server, in five buckets of its table and nearer to the target than
 * itself: it shall believe that it is too far away to keep the entry (`far`).
 *
 * They answer like servers and want the entry of the peer to disappear: asked for anything, they name
 * only each other; `store` they confirm and throw away. As servers they send every honest server
 * requests again and again, so that it takes them as contacts. With `tcp` they have a TCP port too and
 * accept every connection, for a check with `node.dht.join`: `hold` never says anything, `close`
 * closes at once.
 *
 *   node dht-attack.ts, first line of stdin: Config as JSON; it prints {"peers", "bits"}, then per line
 *     go             starts to send requests to the servers
 *     clock <ms>     shifts the clock
 *     tables         asks every server for the nodes nearest to the target: {<ip>: attackers named}
 *     stats          {"asked", "stores", "connections", "most", "perServer"} since the last time:
 *                    requests, entries thrown away, TCP connections, the most at once and per server
 */
import { createSocket, type Socket } from "node:dgram";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { dhtBlindKey, dhtNodeId, dhtPacketKey, dhtTarget } from "../js/src/dht-entry.ts";
import { createDhtAnswer, decodeDhtMessage, encodeDhtAnswer, encodeDhtRequest, openDhtPacket, sealDhtPacket, type DhtContact, type DhtQuery, type DhtReply } from "../js/src/dht-message.ts";
import { dhtCommonBits, dhtCompareDistance } from "../js/src/dht-table.ts";
import { createIdentity, parsePeerIdText, peerIdText, type Identity } from "../js/src/identity.ts";
import { toHex } from "../js/src/bytes.ts";
import { ipBytes, netKey } from "../js/src/mdns.ts";

export type Config = {
	appKey: string;
	/** Peer ID of the victim, and the day (UTC) of its entry. */
	wanted: string;
	day: number;
	/** One attacker per IP; with `spread` more of them on further ports. */
	ips: string[];
	port: number;
	spread?: boolean;
	/** The honest servers. */
	servers: Array<{ ip: string; port: number; peer: string }>;
	tcp: "none" | "hold" | "close";
	/** How often each asks every server (ms). */
	everyMs: number;
};

type Attacker = { id: Identity; node: Uint8Array; ip: string; port: number; socket: Socket };

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const c = JSON.parse(String((await lines.next()).value)) as Config;
const kNet = netKey(c.appKey);
const kDht = dhtPacketKey(kNet);
const target = dhtTarget(dhtBlindKey(kNet, parsePeerIdText(c.wanted), c.day));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
let offset = 0;

const honest = c.servers.map((s) => dhtNodeId(kNet, parsePeerIdText(s.peer))).sort((a, b) => dhtCompareDistance(target, a, b));
/** Nearer than every honest server, and at least 8 bits like the target. */
const near = (node: Uint8Array) => dhtCompareDistance(target, node, honest[0]!) < 0 && dhtCommonBits(target, node) >= 8;

const all: Attacker[] = [];
async function add(id: Identity, node: Uint8Array): Promise<void> {
	const [ip, port] = [c.ips[all.length % c.ips.length]!, c.port + Math.floor(all.length / c.ips.length)];
	const socket = createSocket("udp4");
	await new Promise<void>((r) => socket.bind(port, ip, r));
	all.push({ id, node, ip, port, socket });
}
/** Places to fill: two IDs in a bucket of this server; in all of them an ID is nearer to the target than the server. */
const places = (c.spread ? honest : []).flatMap((h) => {
	const nearer = Array.from({ length: 256 }, (_, i) => i).filter((i) => i < 14 && ((h[i >> 3]! ^ target[i >> 3]!) >> (7 - (i & 7))) & 1);
	return nearer.slice(0, 5).map((bucket) => ({ h, bucket, left: 2 }));
});
while (all.length < c.ips.length || places.some((p) => p.left > 0)) {
	const id = createIdentity(random(32), "classic");
	const node = dhtNodeId(kNet, id.peerId);
	const fits = places.filter((p) => p.left > 0 && dhtCommonBits(p.h, node) === p.bucket);
	if (fits.length === 0 && !(near(node) && all.length < c.ips.length)) continue;
	for (const p of fits) p.left--;
	await add(id, node);
}
const contact = (a: Attacker): DhtContact => ({ peerId: a.id.peerId, ip: ipBytes(a.ip)!, port: a.port });
const nearest = (t: Uint8Array, but: Attacker) => all.filter((a) => a !== but).sort((a, b) => dhtCompareDistance(t, a.node, b.node)).slice(0, 8).map(contact);

let stats = { asked: 0, stores: 0, connections: 0, most: 0, perServer: {} as Record<string, number> };
let openConnections = 0;
/** Own questions of `tables`: txid → answer. */
const waiting = new Map<string, (r: DhtReply) => void>();

const send = (a: Attacker, message: Uint8Array, ip: string, port: number) => a.socket.send(sealDhtPacket(kDht, message, random(12)), port, ip, () => {});
const request = (txid: Uint8Array, query: DhtQuery, sender: Attacker | null) => encodeDhtRequest({ txid, t: Math.floor((Date.now() + offset) / 1000), query, sender: sender && { peerId: sender.id.peerId, tcpPort: c.tcp === "none" ? null : sender.port } });

for (const a of all) {
	a.socket.on("message", (packet, from) => {
		try {
			const raw = openDhtPacket(kDht, new Uint8Array(packet));
			const m = decodeDhtMessage(raw);
			if ("answer" in m) return waiting.get(toHex(m.answer.txid))?.(m.answer.reply);
			const q = m.request.query;
			stats.asked++;
			if (q.kind === "store") stats.stores++;
			const reply: DhtReply =
				q.kind === "ping" ? { kind: "ping", observed: { ip: ipBytes(from.address)!, port: from.port }, tcpPort: c.tcp === "none" ? null : a.port } : q.kind === "store" ? { kind: "store", result: "ok" } : { kind: q.kind, contacts: nearest(q.target, a) };
			send(a, encodeDhtAnswer(createDhtAnswer(a.id, raw, m.request.txid, reply)), from.address, from.port);
		} catch {
			// not for the attackers
		}
	});
	if (c.tcp === "none") continue;
	const server = createServer((s) => {
		stats.connections++;
		stats.most = Math.max(stats.most, ++openConnections);
		const ip = s.remoteAddress ?? "";
		stats.perServer[ip] = (stats.perServer[ip] ?? 0) + 1;
		s.on("error", () => {});
		s.on("close", () => openConnections--);
		if (c.tcp === "close") s.destroy();
		else s.resume();
	});
	await new Promise<void>((r) => server.listen(a.port, a.ip, () => r()));
}

const print = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
print({ peers: all.map((a) => peerIdText(a.id.peerId)), bits: Math.min(...all.filter((a) => near(a.node)).map((a) => dhtCommonBits(target, a.node))) });

/** Asks a server for the nodes nearest to the target, as a client; null: no answer. */
function named(ip: string, port: number): Promise<number | null> {
	const txid = random(8);
	return new Promise((resolve) => {
		const done = (n: number | null) => {
			clearTimeout(timer);
			waiting.delete(toHex(txid));
			resolve(n);
		};
		const timer = setTimeout(() => done(null), 2000);
		waiting.set(toHex(txid), (r) => done("contacts" in r ? r.contacts.filter((x) => all.some((a) => toHex(a.id.peerId) === toHex(x.peerId))).length : null));
		send(all[0]!, request(txid, { kind: "find_node", target }, null), ip, port);
	});
}

for await (const line of { [Symbol.asyncIterator]: () => lines }) {
	const [cmd, arg] = line.split(" ");
	if (cmd === "go") {
		const round = () => {
			for (const a of all) for (const s of c.servers) send(a, request(random(8), { kind: "find_node", target: a.node }, a), s.ip, s.port);
		};
		round();
		setInterval(round, c.everyMs);
		print({ go: true });
	} else if (cmd === "clock") {
		offset = Number(arg);
		print({ clock: offset });
	} else if (cmd === "tables") {
		print(Object.fromEntries(await Promise.all(c.servers.map(async (s) => [s.ip, await named(s.ip, s.port)]))));
	} else if (cmd === "stats") {
		print(stats);
		stats = { asked: 0, stores: 0, connections: 0, most: openConnections, perServer: {} };
	}
}
process.exit(0);
