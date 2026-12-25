/**
 * Many nodes in one process, for `interop/load-nodes.ts` (PLANUNG HL.3): `loadtest nodes <dir>` runs
 * the node of each <dir>/<n>/node.json (n from 0) and prints {"peers": [...]}. Then it takes commands
 * from stdin, one per line, and answers each with one JSON line, in any order:
 *
 * - `status`: {"cmd", "ready": how many nodes have a ready DHT, "least": the fewest contacts of one}
 * - `find <i> <peer>,<peer>…`: node i calls `who` on these, one after the other, and knows nothing but
 *   their peer IDs: {"cmd", "i", "found", "ms": [...], "errors": [...]}
 * - `spread <i> <calls> <mode> <peer>,<peer>…`: node i distributes so many calls of `who`, 16 at once,
 *   over these providers: {"cmd", "i", "counts": {<peer>: n}, "errors": [...]}
 *
 * The end of stdin stops the nodes. Same in go/cmd/loadtest/nodes.go and rust/src/bin/loadtest/nodes.rs.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { balancedCall, closeBalancer, createBalancer, type BalanceMode } from "../distribute.ts";
import { parsePeerIdText } from "../identity.ts";
import { KIND } from "../manifest.ts";
import type { ServiceMethod } from "../rpc.ts";
import { nodeCall, nodeConnect, nodeDhtStatus, runNode, type RunningNode } from "../run.ts";

/** What the nodes of the measurements offer; `peer` is the own peer ID. */
export function loadMethods(peer: () => string): ServiceMethod[] {
	return [
		{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
		{
			name: "data",
			id: 9,
			kind: KIND.output,
			stream: async (c, _in, out) => {
				const block = new Uint8Array(Number(c.args[0]));
				for (let i = 0; i < Number(c.args[1]); i++) await out(block);
				return null;
			},
		},
		{ name: "wait", id: 10, handler: (c) => new Promise((r) => setTimeout(() => r(null), Number(c.args[0]))) },
		{ name: "who", id: 11, handler: () => peer() },
	];
}

async function find(n: RunningNode, i: number, peers: string[]): Promise<unknown> {
	const ms: number[] = [];
	const errors: string[] = [];
	for (const p of peers) {
		const from = performance.now();
		try {
			if ((await nodeCall(n, parsePeerIdText(p), "who")) !== p) throw new Error("another peer");
			ms.push(performance.now() - from);
		} catch (e) {
			errors.push((e as Error).message);
		}
	}
	return { cmd: "find", i, found: ms.length, ms, errors };
}

async function spread(n: RunningNode, i: number, calls: number, mode: string, peers: string[]): Promise<unknown> {
	const b = createBalancer({ providers: peers.map(parsePeerIdText), only: true, dial: (peer) => nodeConnect(n, peer) });
	const counts: Record<string, number> = {};
	const errors: string[] = [];
	let left = calls;
	const track = async () => {
		while (left-- > 0) {
			try {
				const who = String(await balancedCall(b, "who", [], { mode: mode as BalanceMode }));
				counts[who] = (counts[who] ?? 0) + 1;
			} catch (e) {
				errors.push((e as Error).message);
			}
		}
	};
	await Promise.all(Array.from({ length: 16 }, track));
	await closeBalancer(b);
	return { cmd: "spread", i, counts, errors: errors.slice(0, 5) };
}

export async function serveNodes(dir: string): Promise<void> {
	const paths: string[] = [];
	while (existsSync(join(dir, String(paths.length), "node.json"))) paths.push(join(dir, String(paths.length), "node.json"));
	const nodes = await Promise.all(
		paths.map(async (path) => {
			const n = await runNode(path, { methods: loadMethods(() => n.peer), dialLoopback: true });
			return n;
		}),
	);
	const print = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
	print({ peers: nodes.map((n) => n.peer) });
	const command = async (line: string): Promise<unknown> => {
		const [cmd, i = "", ...a] = line.split(" ");
		const n = nodes[Number(i)]!;
		if (cmd === "find") return find(n, Number(i), a[0]!.split(","));
		if (cmd === "spread") return spread(n, Number(i), Number(a[0]), a[1]!, a[2]!.split(","));
		const all = nodes.map((x) => nodeDhtStatus(x)!);
		return { cmd, ready: all.filter((s) => s.state === "ready").length, least: Math.min(...all.map((s) => s.contacts)) };
	};
	for await (const line of createInterface({ input: process.stdin })) void command(line).then(print, (e: Error) => print({ error: e.message }));
	await Promise.all(nodes.map((n) => n.close()));
}
