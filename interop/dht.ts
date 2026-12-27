/**
 * The own DHT across languages (SPEC 2.3, 2.4, PLANUNG 69 steps 4d.3 to 4d.5): real nodes from
 * node.json in each language (TS, Go, Rust), asked by a server of the DHT in each language (9
 * combinations).
 *
 * - `ping`, `store` (new, the same again, with a changed `seq`), `find_value` and `find_node` until
 *   the asked node has checked the asking one with its own `ping` and names it. Then each language
 *   reads from each node the entries that all three have stored there. The lines must be the
 *   same for all combinations.
 * - Per node with bare packets: the answer to each request has at most three times its size
 *   (measured); a repeated packet, one with another `appKey` and one that is too old get no answer.
 * - Per language: a node without `"dht"` has no UDP socket, with `"dht"` it has one (Windows:
 *   netstat, Linux: ss; elsewhere this part is left out).
 * - Twelve nodes, four per language, know only the address of the first one: each finds the
 *   addresses of each other one in the DHT, and calls it only with its peer ID. The next day
 *   (moved clocks) they still do. One per language starts again with nothing but its `dht.cache`.
 *   Three each in Go and Rust listen for QUIC on the port of the DHT, and publish that address, too.
 * - `"verify"` and `"paths"` against nodes without a token and attackers: interop/dht-verify.ts.
 * - `"metadata": 2` with `"dht"`: refused with `conflict`.
 *
 *   node interop/dht.ts               (builds the drivers first)
 *   node interop/dht.ts --no-build    (from interop/run.ts, which built them)
 *
 * Everything listens only on 127.0.0.1.
 */
import { spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { readFileSync, writeFileSync } from "node:fs";
import { createDhtEntry, dhtPacketKey, dhtTarget } from "../js/src/dht-entry.ts";
import { decodeDhtMessage, encodeDhtRequest, openDhtPacket, sealDhtPacket, type DhtQuery } from "../js/src/dht-message.ts";
import { peerIdText } from "../js/src/identity.ts";
import { netKey } from "../js/src/mdns.ts";
import { parseMultiaddr } from "../js/src/multiaddr.ts";
import { APP_KEY, build, cleanUp, everyone, failures, identityOf, kNet, langs, random, report, run, serve, sleep, startNode, stop, until, type Lang, type Member, type Node } from "./dht-nodes.ts";
import { attackers, verify } from "./dht-verify.ts";

const ask = (lang: Lang, n: number, to: Node, peers: string[] = []) => run(lang, ["ask", APP_KEY, String(n), `127.0.0.1:${to.port}`, to.peer, ...peers]);

/** Sends bare packets to a node; returns what is wrong, empty if nothing. */
async function bare(to: Node): Promise<{ errors: string[]; sizes: string }> {
	const socket = createSocket("udp4");
	const got: Uint8Array[] = [];
	socket.on("message", (b) => got.push(new Uint8Array(b)));
	await new Promise<void>((r) => socket.bind(0, "127.0.0.1", r));
	const send = (p: Uint8Array) => new Promise((r) => socket.send(p, to.port, "127.0.0.1", r));
	const packet = (query: DhtQuery, key = kNet, age = 0) => sealDhtPacket(dhtPacketKey(key), encodeDhtRequest({ txid: random(8), t: Math.floor(Date.now() / 1000) - age, query, sender: null }), random(12));
	const answers = async (n: number, ms: number) => {
		for (const end = Date.now() + ms; got.length < n && Date.now() < end; ) await sleep(10);
		return got.length;
	};
	const errors: string[] = [];
	const sizes: string[] = [];
	try {
		const now = Date.now();
		const entry = createDhtEntry(identityOf(0x70), kNet, [parseMultiaddr("/ip4/192.0.2.112/tcp/4100")], 3600, now, Math.floor(now / 86_400_000), random(12));
		const target = dhtTarget(entry.blindKey);
		let first: Uint8Array | undefined;
		for (const query of [{ kind: "ping" }, { kind: "find_node", target }, { kind: "store", entry }, { kind: "find_value", target }] as DhtQuery[]) {
			const p = packet(query);
			first ??= p;
			const n = got.length;
			await send(p);
			if ((await answers(n + 1, 3000)) !== n + 1) {
				errors.push(`${query.kind}: no answer`);
				continue;
			}
			const a = got[n]!;
			const m = decodeDhtMessage(openDhtPacket(dhtPacketKey(kNet), a));
			if (!("answer" in m) || m.answer.reply.kind !== query.kind) errors.push(`${query.kind}: wrong answer`);
			if (a.length > 3 * p.length) errors.push(`${query.kind}: ${a.length} bytes for ${p.length}`);
			sizes.push(`${query.kind} ${p.length}→${a.length}`);
		}
		const n = got.length;
		await send(first!);
		await send(packet({ kind: "ping" }, netKey("dht-other")));
		await send(packet({ kind: "ping" }, kNet, 90));
		if ((await answers(n + 1, 500)) !== n) errors.push("an answer to a repeated, foreign or old packet");
		await send(packet({ kind: "ping" }));
		if ((await answers(n + 1, 3000)) !== n + 1) errors.push("silent after bad packets");
	} finally {
		socket.close();
	}
	return { errors, sizes: sizes.join(", ") };
}

/** Number of UDP sockets of a process; undefined if this system has no way to tell. */
function udpSockets(pid: number): number | undefined {
	const lines = (cmd: string, args: string[]) => (spawnSync(cmd, args, { encoding: "utf8" }).stdout ?? "").split(/\r?\n/);
	if (process.platform === "win32") return ["UDP", "UDPv6"].flatMap((p) => lines("netstat", ["-ano", "-p", p])).filter((l) => l.trim().split(/\s+/).at(-1) === String(pid) && l.trim().startsWith("UDP")).length;
	if (process.platform === "linux") return lines("ss", ["-uanpH"]).filter((l) => l.includes(`pid=${pid},`)).length;
	return undefined;
}

/**
 * Of the 8 nearest the last one may refuse: it knows 8 nearer ones, with the owner. A node that first
 * published when it knew 6 others keeps that entry for its 45 minutes: 11 are not twice as many.
 */
const NEAREST = /^ready contacts=11 .*published=[5-8]$/;

/** The searches of twelve nodes, four per language; three each in Go and Rust share the port with QUIC. */
async function twelve(): Promise<void> {
	const limits = { dhtRequestsPerIp: 10_000, dhtStoresPerIp: 10_000, dialsPerIp: 1000, handshakeRate: 1000, connectionsPerIp: 1000 }; // all have the same IP here
	const more = { limits, mode: "open", connect: { lookup: false } };
	const all: Member[] = [];
	const add = async (i: number, bootstrap: string[]) => {
		const lang = langs[i % 3]!;
		all[i] = { name: `${lang}${Math.floor(i / 3) + 1}`, lang, node: await startNode(lang, { mode: "server", bootstrap }, more, undefined, i >= 3 && lang !== "ts") };
	};
	await add(0, []);
	await Promise.all(Array.from({ length: 11 }, (_, i) => add(i + 1, [`/ip4/127.0.0.1/udp/${all[0]!.node.port}`])));
	const reached = async (what: string, some: Member[], want: RegExp, ms?: number) => {
		let last: string[] = [];
		const ok = async () => (last = await Promise.all(some.map((m) => m.node.send("status")))).every((s) => want.test(s));
		await until(what, ok, ms).catch((e: Error) => {
			throw new Error(`${e.message}: ${some.map((m, i) => `${m.name} ${last[i]}`).join("; ")}`);
		});
	};
	const day = 86_400_000;
	const clock = (offset: number) => Promise.all(all.map((m) => m.node.send(`clock ${offset}`)));
	// a node that knows too few looks again after 5, 10 and 20 s
	await reached("all have published", all, /^ready contacts=11 .*published=[1-9]$/, 60_000);
	// the first ones have published while there were few: they do it again after a minute
	await clock(61_000);
	await reached("all have published at the nearest servers", all, NEAREST);
	await clock(0); // like the clock of a node that starts again
	report("each finds each other one  ", await everyone(all, "lookup"));
	report("each calls each other one only with its peer ID  ", await everyone(all, "call"));

	// without start contacts in node.json, on the same port
	for (const m of all.slice(-3)) {
		await stop(m.node.child);
		const c = JSON.parse(readFileSync(m.node.path, "utf8"));
		writeFileSync(m.node.path, JSON.stringify({ ...c, dht: { mode: "server" } }));
		m.node = await serve(m.lang, m.node.path, m.node.address);
	}
	// whatever they have published: an entry from the clock a minute ahead is later than their new one
	await reached("ready with dht.cache", all.slice(-3), /^ready contacts=11 /);
	report("the same after three have started again only with dht.cache  ", await everyone(all, "lookup"));

	// from 23:59 to midnight: tomorrow's entries go out at a random time before it
	const midnight = day * (Math.floor(Date.now() / day) + 1);
	const at = (ms: number) => clock(midnight + ms - Date.now());
	const stored = async () => (await Promise.all(all.map((m) => m.node.send("status")))).reduce((n, s) => n + Number(/stored=(\d+)/.exec(s)![1]), 0);
	// started in the last hour (UTC), some of tomorrow's are out already: then twice as many never come
	const early = midnight - Date.now() > 3_600_000;
	const before = await stored();
	await at(-6000);
	if (early) await until("the entries of tomorrow", async () => (await stored()) >= 2 * before);
	else await sleep(6000);
	await at(1000);
	report("the same after midnight  ", await everyone(all, "lookup"));
	await at(61 * 60_000);
	let wrong = "";
	await until("today's entries again", async () => !(wrong = await everyone(all, "lookup"))).catch(() => {});
	report("the same an hour later  ", wrong);
	await Promise.all(all.map((m) => stop(m.node.child)));
}

if (!process.argv.includes("--no-build")) build();

try {
	const nodes = {} as Record<Lang, Node>;
	for (const lang of langs) nodes[lang] = await startNode(lang, { mode: "server" });

	console.log("Own DHT (4d.3): asking → asked, result");
	const own = "ping=ok store=ok,known,invalid value=same node=self";
	const askers = langs.map((_, i) => 0x21 + i);
	const peers = askers.map((n) => peerIdText(identityOf(n).peerId));
	const read = askers.map((n) => `/ip4/192.0.2.${n}/tcp/4100`).join();
	for (const [i, from] of langs.entries()) {
		for (const to of langs) {
			const r = await ask(from, askers[i]!, nodes[to]);
			report(`${`${from} → ${to}`.padEnd(16)}`, r === `${own} read= contacts=1` ? "" : r);
		}
	}
	for (const [i, from] of langs.entries()) {
		for (const to of langs) {
			const r = await ask(from, 0x31 + i, nodes[to], peers);
			report(`${`${from} → ${to}`.padEnd(16)}entries of all  `, r === `${own} read=${read} contacts=1` ? "" : r);
		}
	}

	console.log("\nBare packets: node, sizes, result");
	for (const lang of langs) {
		const { errors, sizes } = await bare(nodes[lang]);
		report(`${lang.padEnd(6)}${sizes}  `, errors.join("; "));
	}

	console.log('\nUDP sockets: node, without "dht", with "dht"');
	for (const lang of langs) {
		const off = await startNode(lang, false);
		const [without, on] = [udpSockets(off.child.pid!), udpSockets(nodes[lang].child.pid!)];
		if (without === undefined) console.log(`${lang.padEnd(6)}not measured on ${process.platform}`);
		else report(`${lang.padEnd(6)}${without} ${on}  `, off.port === 0 && without === 0 && on === 1 ? "" : `port ${off.port}`);
		await stop(off.child);
	}
	console.log("\nTwelve nodes, four per language");
	await twelve();

	console.log('\n"metadata": 2 with "dht"');
	for (const lang of langs) {
		const refused = await startNode(lang, true, { metadata: 2 }).then(
			() => "it runs",
			(e: Error) => (/metadata/.test(e.message) && /dht/.test(e.message) ? "" : e.message),
		);
		report(lang.padEnd(6), refused);
	}

	console.log('\n"verify": three nodes per language with a token, one without the right');
	await verify();
	console.log('\n"paths": 12 attackers near the target name only each other');
	await attackers();
	console.log(failures() === 0 ? "Own DHT: all combinations passed" : `Own DHT: ${failures()} errors`);
} catch (e) {
	report("Own DHT: ", (e as Error).message);
} finally {
	await cleanUp();
}
process.exit(failures() === 0 ? 0 : 1);
