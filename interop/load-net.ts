/**
 * Calls and data between two nodes when the network has a delay and loses packets, over TCP and over
 * QUIC, in Go and Rust (PLANUNG QU4.7). Runs in a container: `node interop/load-docker.ts net`.
 *
 *   … [--only go,rust] [--loss 0,1,5] [--rtt 20] [--seconds 4] [--rounds 3] [--what "steady,data"]
 *
 *   one     one call after the other
 *   steady  200 calls per second, whether or not the earlier ones are answered
 *   many    always 64 calls at once
 *   data    a stream with items of 60 KiB
 *   again   a new connection until the answer to its first call, profile `pq`: the two know each other
 *   first   the same at the first contact, each time as another node
 *
 * Client and server are in two network namespaces with a router between them, which loses `--loss` percent
 * of the packets each way (quic-spike/net.ts). The nodes are those of load.ts, but run as an ordinary user:
 * root could take larger buffers than usual.
 */
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import type { Profile } from "../js/src/identity.ts";
import { cleanUp, computer, createNode, DRIVERS, langs, measured, option, start, stop, type Driver, type Lang, type Measured } from "./load-world.ts";
import { condition, network } from "./quic-spike/net.ts";

const list = (name: string, all: string) => (option(name) ?? all).split(",");
const only = list("only", "go,rust");
const losses = list("loss", "0,1,5");
const whats = list("what", "one,steady,many,data,again,first");
const rtt = Number(option("rtt") ?? 20);
const seconds = option("seconds") ?? "4";
const rounds = Number(option("rounds") ?? 3);
const profile: Profile = "pq";
/** Each first contact is one value, and at 5 % about half of them lose a packet: it takes many. */
const CONTACTS = 35 * rounds;

/** The program of this language in a namespace. */
const inside = (ns: string, lang: Lang): Driver => {
	const [cmd, args] = DRIVERS[lang];
	return ["ip", ["netns", "exec", ns, "setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", cmd, ...args]];
};

/** The folder of a node, for the user it runs as. */
async function node(more: Record<string, unknown> = {}): Promise<string> {
	const { path } = await createNode(profile, more);
	spawnSync("chown", ["-R", "1000:1000", dirname(path)]);
	return path;
}

const middle = (v: number[]) => v.toSorted((a, b) => a - b)[Math.floor(v.length / 2)]!;
const text = (all: Measured[]) => {
	if (all[0]!.mbPerSecond !== undefined) return `${(middle(all.map((m) => m.mbPerSecond!)) * 8).toFixed(1)} Mbit/s`;
	return (["p50", "p99"] as const).map((k) => middle(all.map((m) => m[k]!)).toFixed(0)).join(" / ");
};

network();
spawnSync("chmod", ["755", dirname(dirname(await node()))]);
try {
	console.log(`${computer()}\n${rtt} ms round trip, ${rounds} rounds of ${seconds} s, the median counts; ms: half / 99 of 100 answers\n`);
	console.log("| Loss each way | What | Node | TCP | QUIC |\n|---|---|---|---|---|");
	for (const loss of losses) {
		condition(rtt / 2, loss);
		for (const lang of langs.filter((l) => only.includes(l))) {
			const s = start(inside("server", lang), ["serve", await node({ listen: ["/ip4/10.2.0.2/tcp/4100", "/ip4/10.2.0.2/udp/4100/quic-v1"] })]);
			const { peer } = await s.next<{ peer: string }>();
			const client = await node();
			for (const what of whats) {
				const over: Measured[][] = [[], []];
				// in turn, so that both see the same computer
				for (let i = 0; i < (what === "first" ? CONTACTS : rounds); i++)
					for (const [k, ma] of ["/ip4/10.2.0.2/tcp/4100", "/ip4/10.2.0.2/udp/4100/quic-v1"].entries())
						over[k]!.push(await measured(inside("client", lang), ["run", what === "first" ? await node() : client, peer, ma, what, seconds]));
				console.log(`| ${loss} % | ${what} | ${lang} | ${over.map(text).join(" | ")} |`);
			}
			await stop(s.child);
		}
	}
} finally {
	await cleanUp();
}
process.exit(0);
