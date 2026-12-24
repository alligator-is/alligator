/**
 * Runs in the control pod of interop/k8s-dht.ts, started with `kubectl exec -i`: the only way from
 * outside to the nodes in the cluster. Reads one JSON object per line and answers each with
 * `{"id", "ms", "value"}` or `{"id", "error"}`, in any order; `ms` is the time inside the cluster.
 *
 *   {"id", "op": "uptime"}                    uptime of the machine in seconds, the clock of k8s-pod.sh
 *   {"id", "op": "ask", "ip", "line"}         a command for the driver in the pod with this IP
 *   {"id", "op": "ping", "appKey", "ips"}     asks each node with `ping` with this key: who answers
 *   {"id", "op": "named", "appKey", "ips", "peer"}
 *                                             the IP under which each node names this peer to others
 *                                             (`find_node` for its ID); null: it does not name it
 */
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { equalBytes } from "../js/src/bytes.ts";
import { dhtNodeId } from "../js/src/dht-entry.ts";
import { dhtAsk, ipText, startDht, type DhtService } from "../js/src/dht-service.ts";
import { createIdentity, parsePeerIdText } from "../js/src/identity.ts";
import { ipBytes, netKey } from "../js/src/mdns.ts";

const PORT = 4100;
type Request = { id: number; op: string; ip?: string; line?: string; appKey?: string; ips?: string[]; peer?: string };

/** One connection per pod; the driver answers one command after the other. */
type Link = { socket: Socket; waiting: Array<{ resolve: (line: string) => void; reject: (e: Error) => void }> };
const links = new Map<string, Link>();

function link(ip: string): Link {
	const known = links.get(ip);
	if (known) return known;
	const l: Link = { socket: connect({ host: ip, port: 4199 }), waiting: [] };
	l.socket.setTimeout(5000, () => l.socket.connecting && l.socket.destroy(new Error("no connection")));
	l.socket.on("error", () => {});
	l.socket.once("close", () => {
		links.delete(ip);
		for (const w of l.waiting.splice(0)) w.reject(new Error(`${ip} does not answer`));
	});
	createInterface({ input: l.socket })
		.on("line", (line) => l.waiting.shift()?.resolve(line))
		.on("error", () => {}); // readline passes on that of the socket
	links.set(ip, l);
	return l;
}

const ask = (ip: string, line: string): Promise<string> =>
	new Promise((resolve, reject) => {
		const l = link(ip);
		l.waiting.push({ resolve, reject });
		l.socket.write(`${line}\n`);
	});

/** A client of the DHT for each `appKey`: nobody takes it into a table. */
const clients = new Map<string, Promise<DhtService>>();
function client(appKey: string): Promise<DhtService> {
	const known = clients.get(appKey);
	if (known) return known;
	const identity = createIdentity(crypto.getRandomValues(new Uint8Array(32)), "classic");
	const s = startDht({ identity, kNet: netKey(appKey), ips: ["0.0.0.0"], port: 0, server: () => false, tcpPort: null, scope: "lan", perSubnet: 0 });
	clients.set(appKey, s);
	return s;
}

async function run(r: Request): Promise<unknown> {
	if (r.op === "uptime") return Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
	if (r.op === "ask") return ask(r.ip!, r.line!);
	const s = await client(r.appKey!);
	const to = (ip: string) => ({ ip: ipBytes(ip)!, port: PORT });
	if (r.op === "ping") return (await Promise.all(r.ips!.map((ip) => dhtAsk(s, to(ip), { kind: "ping" }).then(() => true, () => false)))).filter(Boolean).length;
	const peer = parsePeerIdText(r.peer!);
	const target = dhtNodeId(netKey(r.appKey!), peer);
	const named = async (ip: string) => {
		const a = await dhtAsk(s, to(ip), { kind: "find_node", target });
		const c = "contacts" in a.reply ? a.reply.contacts.find((x) => equalBytes(x.peerId, peer)) : undefined;
		return c ? ipText(c.ip) : null;
	};
	return Promise.all(r.ips!.map((ip) => named(ip).catch(() => null)));
}

for await (const line of createInterface({ input: process.stdin })) {
	const r = JSON.parse(line) as Request;
	const t0 = performance.now();
	run(r).then(
		(value) => console.log(JSON.stringify({ id: r.id, ms: Math.round(performance.now() - t0), value })),
		(e: Error) => console.log(JSON.stringify({ id: r.id, error: e.message })),
	);
}
process.exit(0);
