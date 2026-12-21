/**
 * TS driver for the NAT test environment (PLANUNG 67 step 4b.6, D3):
 * `node nattest.ts run <node.json> [connect <peer> <multiaddr>]… [dial <peer> <multiaddr> [punch]]`
 * runs the node and prints `{"peer": …}`; connects to helpers, dials the target (also over a
 * relay address), calls echo and prints one JSON line. TS has no hole punching (P2): with
 * `punch` it reports `"direct": false`. The node folders come from the Rust driver (`nattest init`).
 */
import { parsePeerIdText } from "../identity.ts";
import { parseMultiaddr } from "../multiaddr.ts";
import { invokeName, type RpcConn } from "../rpc.ts";
import { nodeDial, runNode, type RunningNode } from "../run.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emit = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);

async function dialRetry(n: RunningNode, peer: string, ma: string, tries: number): Promise<RpcConn | undefined> {
	for (let i = 0; i < tries; i++) {
		try {
			return await nodeDial(n, parsePeerIdText(peer), [parseMultiaddr(ma)]);
		} catch {
			await sleep(200);
		}
	}
	return undefined;
}

async function dial(n: RunningNode, peer: string, ma: string, punch: boolean): Promise<number> {
	const t0 = Date.now();
	const conn = await dialRetry(n, peer, ma, 150); // until the target's reservation holds
	if (!conn) {
		emit({ connected: false });
		return 1;
	}
	const out: Record<string, unknown> = { connected: true, connectMs: Date.now() - t0, relayed: ma.includes("/alg-relay/") };
	out.echo = await invokeName(conn, "echo", ["x"]).then(
		() => true,
		() => false,
	);
	if (punch) {
		out.direct = false; // no hole punching in TS (13.4, PLANUNG P2)
		out.punchError = "not supported";
	}
	emit(out);
	return out.echo ? 0 : 1;
}

const args = process.argv.slice(2);
if (args[0] !== "run" || args.length < 2) {
	process.stderr.write("usage: nattest run <node.json> [connect <peer> <ma>]… [dial <peer> <ma> [punch]]\n");
	process.exit(2);
}
const n = await runNode(args[1]!, { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }] });
emit({ peer: n.peer });
let dialed = false;
let code = 0;
for (let i = 2; i < args.length; ) {
	if (args[i] === "connect") {
		await dialRetry(n, args[i + 1]!, args[i + 2]!, 100);
		i += 3;
	} else if (args[i] === "dial") {
		const punch = args[i + 3] === "punch";
		code = await dial(n, args[i + 1]!, args[i + 2]!, punch);
		dialed = true;
		i += punch ? 4 : 3;
	} else {
		process.stderr.write(`nattest: unknown ${args[i]}\n`);
		process.exit(2);
	}
}
if (dialed) {
	await n.close();
	process.exit(code);
}
// serve until stdin ends, then stop cleanly (port mapping is deleted, D7)
process.stdin.resume();
process.stdin.once("end", () => {
	void n.close().then(() => process.exit(0));
});
