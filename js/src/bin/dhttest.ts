/**
 * TS driver for the interop of the own DHT (SPEC 2.3, 2.4, `interop/dht.ts`):
 *
 *     dhttest serve <node.json>
 *         runs the node (dials loopback, looks every 100 ms what the DHT has to do), prints
 *         {"peer", "dhtPort"} and one line for each line of stdin, whose end stops it:
 *           lookup <peer>   the addresses found in the DHT, joined by "+", or "none"
 *           call <peer> [<method>]
 *                           node.dht.info of the peer, connected only with its peer ID
 *           status          state, contacts, entries for others and servers with the own entry,
 *                           with "verify" also the verified contacts
 *           revoke <peer> <hex>
 *                           passes a signed revocation on to the peer (admin.revocations.put)
 *           mlookup <peer>  the addresses found in the Mainline DHT (2.5), or "none"
 *           mstatus         its state, contacts and nodes with the own entry
 *           clock <ms>      shifts the clock of the node to this many ms from the real time
 *           later <ms>      the same, and its waiting times are over so much earlier (only forward)
 *         It does not start with the public start contacts of the Mainline DHT.
 *     dhttest ask <appKey> <n> <ip>:<port> <peer> [<peer>]…
 *         a server of the DHT on 127.0.0.1 (seed: 32 times the byte n) asks the node at this
 *         address: ping, store of its own entry (address /ip4/192.0.2.<n>/tcp/4100) twice and once
 *         with a changed seq, find_value of it, find_node of itself until the node has taken it
 *         into its table, then find_value and opening of the entry of each further peer. Prints
 *         one line, the same in all languages.
 *
 *     dhttest find <appKey> <paths> <peer> <ip>:<port> [<ip>:<port>]…
 *         a client of the DHT that knows only the servers at these addresses and searches on so many
 *         separate paths; prints the addresses in the entry of the peer, or "none"
 *
 * Same in go/cmd/dhttest and rust/src/bin/dhttest.rs.
 */
import { createInterface } from "node:readline";
import { parseAddressRecord } from "../addrrecord.ts";
import { equalBytes, fromHex } from "../bytes.ts";
import { monotonicNow } from "../clock.ts";
import { loadNodeConfig } from "../config-load.ts";
import { createDhtEntry, dhtBlindKey, dhtNodeId, dhtTarget, openDhtEntry, type DhtEntry } from "../dht-entry.ts";
import { dhtAsk, dhtStatus, startDht, closeDht } from "../dht-service.ts";
import { dhtLookup } from "../dht-lookup.ts";
import type { DhtQuery, DhtReply } from "../dht-message.ts";
import { createIdentity, parsePeerIdText, type PeerId } from "../identity.ts";
import { mainlineTestOnly } from "../mainline-node.ts";
import { ipBytes, netKey } from "../mdns.ts";
import { multiaddrText, parseMultiaddr } from "../multiaddr.ts";
import { nodeCall, nodeDhtLookup, nodeDhtStatus, nodeMainlineLookup, nodeMainlineStatus, runNode } from "../run.ts";

async function serve(path: string): Promise<void> {
	let offset = 0;
	let ahead = 0;
	const test = { tickMs: 100, clock: () => monotonicNow() + ahead };
	mainlineTestOnly((await loadNodeConfig(path)).config);
	const n = await runNode(path, { now: () => Date.now() + offset, dialLoopback: true, dhtTest: test, mainlineTest: test });
	const print = (line: string) => process.stdout.write(line + "\n");
	const command = async ([name, arg = "", hex = ""]: string[]): Promise<string> => {
		if (name === "lookup") return recordText(await nodeDhtLookup(n, parsePeerIdText(arg)));
		if (name === "call") return JSON.stringify(await nodeCall(n, parsePeerIdText(arg), hex || "node.dht.info"));
		if (name === "mlookup") return (await nodeMainlineLookup(n, parsePeerIdText(arg)))?.map(multiaddrText).join("+") ?? "none";
		if (name === "mstatus") {
			const m = nodeMainlineStatus(n);
			return m ? `${m.state} contacts=${m.contacts} published=${m.published}` : "off";
		}
		if (name === "revoke") return await nodeCall(n, parsePeerIdText(arg), "admin.revocations.put", [fromHex(hex)]), "ok";
		if (name === "clock") return (offset = Number(arg)), "ok";
		if (name === "later") return (offset = ahead = Number(arg)), "ok";
		const s = nodeDhtStatus(n);
		return s ? `${s.state} contacts=${s.contacts} stored=${s.stored} published=${s.published}${s.verified === null ? "" : ` verified=${s.verified}`}` : "off";
	};
	print(JSON.stringify({ peer: n.peer, dhtPort: n.dhtPort ?? 0 }));
	for await (const line of createInterface({ input: process.stdin })) print(await command(line.split(" ")).catch((e: Error) => `error ${e.message}`));
	await n.close();
}

const recordText = (record: Uint8Array | null) => (record ? parseAddressRecord(record).addrs.map(multiaddrText).join("+") : "none");

async function ask(appKey: string, n: number, addr: string, peer: string, peers: string[]): Promise<string> {
	const kNet = netKey(appKey);
	const identity = createIdentity(new Uint8Array(32).fill(n), "classic");
	const s = await startDht({ identity, kNet, ips: ["127.0.0.1"], port: 0, server: () => true, tcpPort: null, scope: "public", perSubnet: 2 });
	const { ip, port } = addressOf(addr);
	const call = async (q: DhtQuery): Promise<DhtReply> => (await dhtAsk(s, { ip, port, peerId: parsePeerIdText(peer) }, q)).reply;
	const out: string[] = [];

	const pong = await call({ kind: "ping" });
	const seen = pong.kind === "ping" && equalBytes(pong.observed.ip, ipBytes("127.0.0.1")!) && pong.observed.port === s.port;
	out.push(`ping=${seen && pong.tcpPort === port ? "ok" : JSON.stringify(pong)}`);

	const now = Date.now();
	const entry = createDhtEntry(identity, kNet, [parseMultiaddr(`/ip4/192.0.2.${n}/tcp/4100`)], 3600, now, Math.floor(now / 86_400_000), crypto.getRandomValues(new Uint8Array(12)));
	const results: string[] = [];
	for (const e of [entry, entry, { ...entry, seq: entry.seq + 1 }]) {
		const r = await call({ kind: "store", entry: e });
		results.push(r.kind === "store" ? r.result : "?");
	}
	out.push(`store=${results.join()}`);

	const find = async (target: Uint8Array): Promise<DhtEntry | undefined> => {
		const r = await call({ kind: "find_value", target });
		return "entry" in r ? r.entry : undefined;
	};
	const found = await find(dhtTarget(entry.blindKey));
	out.push(`value=${found && equalBytes(found.sig, entry.sig) ? "same" : "wrong"}`);

	let node = "missing";
	for (let i = 0; i < 30 && node === "missing"; i++) {
		const r = await call({ kind: "find_node", target: dhtNodeId(kNet, identity.peerId) });
		const first = "contacts" in r ? r.contacts[0] : undefined;
		if (first && equalBytes(first.peerId, identity.peerId)) node = first.port === s.port ? "self" : "wrong port";
		else await new Promise((r) => setTimeout(r, 100));
	}
	out.push(`node=${node}`);

	const read = async (p: PeerId): Promise<string> => {
		const at = Date.now();
		const today = Math.floor(at / 86_400_000);
		for (const day of [today, today - 1]) {
			const e = await find(dhtTarget(dhtBlindKey(kNet, p, day)));
			if (!e) continue;
			const r = openDhtEntry(e, kNet, p, day, at);
			return "error" in r ? r.error : recordText(r.record);
		}
		return "none";
	};
	const texts: string[] = [];
	for (const p of peers) texts.push(await read(parsePeerIdText(p)));
	out.push(`read=${texts.join()}`, `contacts=${dhtStatus(s).contacts}`);
	await closeDht(s);
	return out.join(" ");
}

const addressOf = (addr: string) => ({ ip: ipBytes(addr.slice(0, addr.lastIndexOf(":")))!, port: Number(addr.slice(addr.lastIndexOf(":") + 1)) });

async function find(appKey: string, paths: number, peer: string, servers: string[]): Promise<string> {
	const identity = createIdentity(crypto.getRandomValues(new Uint8Array(32)), "classic");
	const s = await startDht({ identity, kNet: netKey(appKey), ips: ["127.0.0.1"], port: 0, server: () => false, tcpPort: null, scope: "public", perSubnet: 2, paths });
	for (const addr of servers) await dhtAsk(s, addressOf(addr), { kind: "ping" });
	const record = await dhtLookup(s, parsePeerIdText(peer));
	await closeDht(s);
	return recordText(record);
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "serve" && args.length === 1) await serve(args[0]!);
else if (mode === "ask" && args.length >= 4) process.stdout.write((await ask(args[0]!, Number(args[1]), args[2]!, args[3]!, args.slice(4))) + "\n");
else if (mode === "find" && args.length >= 4) process.stdout.write((await find(args[0]!, Number(args[1]), args[2]!, args.slice(3))) + "\n");
else {
	process.stderr.write("usage: dhttest serve <node.json> | ask <appKey> <n> <ip>:<port> <peer> [<peer>]… | find <appKey> <paths> <peer> <ip>:<port> [<ip>:<port>]…\n");
	process.exit(2);
}
