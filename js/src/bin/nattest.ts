/**
 * TS driver for the NAT test environment (PLANUNG 67 step 4b.6, D3):
 * `node nattest.ts run <node.json> [connect <peer> <multiaddr>]… [dial <peer> <multiaddr> [punch]]`
 * runs the node and prints `{"peer": …}`; connects to helpers, dials the target (also over a
 * relay address), calls echo, tries hole punching (13.4, 4b.6b) and prints one JSON line.
 * The node folders come from the Rust driver (`nattest init`).
 *
 * WebSocket (PLANUNG WS.6): the first line also names the URLs of the WebSocket listeners;
 * `ALLIGATOR_WS_IDLE_MS` shortens ping and dead time of the listeners; after the echo the dial
 * calls `admin.status`, with `ALLIGATOR_WS_QUIET_MS` stays quiet that long and calls echo
 * again, then closes gently and reports how long that took (`closeMs`). `seenAs` is the own
 * address in the target's `admin.peers` (behind a proxy from `Forwarded`, WS.7);
 * `ALLIGATOR_DIAL_TRIES` limits the dial attempts (default 150, 200 ms apart).
 */
import { source } from "../api.ts";
import { equalBytes } from "../bytes.ts";
import { parsePeerIdText } from "../identity.ts";
import { parseMultiaddr } from "../multiaddr.ts";
import { closeRpcGracefully, invokeName, type RpcConn } from "../rpc.ts";
import { nodeDial, nodeHolePunch, runNode, type RunningNode } from "../run.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emit = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);

let lastError = "";
async function dialRetry(n: RunningNode, peer: string, ma: string, tries: number): Promise<RpcConn | undefined> {
	for (let i = 0; i < tries; i++) {
		try {
			return await nodeDial(n, parsePeerIdText(peer), [parseMultiaddr(ma)]);
		} catch (e) {
			lastError = e instanceof Error ? e.message : String(e);
			await sleep(200);
		}
	}
	return undefined;
}

async function dial(n: RunningNode, peer: string, ma: string, punch: boolean): Promise<number> {
	const t0 = Date.now();
	const conn = await dialRetry(n, peer, ma, Number(process.env.ALLIGATOR_DIAL_TRIES ?? 150)); // until the target's reservation holds
	if (!conn) {
		emit({ connected: false, error: lastError, failMs: Date.now() - t0 });
		return 1;
	}
	const out: Record<string, unknown> = { connected: true, connectMs: Date.now() - t0, relayed: ma.includes("/alg-relay/") };
	const ok = (p: Promise<unknown>) =>
		p.then(
			() => true,
			() => false,
		);
	out.echo = await ok(invokeName(conn, "echo", ["x"]));
	out.admin = await ok(invokeName(conn, "admin.status"));
	try {
		for await (const it of source(conn, "admin.peers", [false])) {
			const m = it as Record<string, unknown>;
			const id = m["peer-id"];
			if (id instanceof Uint8Array && equalBytes(id, n.peerId)) out.seenAs = m.address;
		}
	} catch {
		out.seenAs = null;
	}
	const quiet = Number(process.env.ALLIGATOR_WS_QUIET_MS ?? 0);
	if (quiet > 0) {
		await sleep(quiet);
		out.quietEcho = await ok(invokeName(conn, "echo", ["q"]));
	}
	if (punch) {
		const t1 = Date.now();
		try {
			const d = await nodeHolePunch(n, conn);
			out.punchMs = Date.now() - t1;
			out.direct = true;
			out.directEcho = await invokeName(d, "echo", ["y"]).then(
				() => true,
				() => false,
			);
		} catch (e) {
			out.punchMs = Date.now() - t1;
			out.direct = false;
			out.punchError = (e as Error).message;
			out.relayEcho = await invokeName(conn, "echo", ["z"]).then(
				() => true,
				() => false,
			); // the relay still works
		}
	}
	const t2 = Date.now();
	await closeRpcGracefully(conn);
	out.closeMs = Date.now() - t2;
	emit(out);
	return out.echo ? 0 : 1;
}

const args = process.argv.slice(2);
if (args[0] !== "run" || args.length < 2) {
	process.stderr.write("usage: nattest run <node.json> [connect <peer> <ma>]… [dial <peer> <ma> [punch]]\n");
	process.exit(2);
}
const idle = Number(process.env.ALLIGATOR_WS_IDLE_MS ?? 0);
const n = await runNode(args[1]!, {
	methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }],
	...(idle > 0 ? { wsTimers: { idleMs: idle, deadMs: idle } } : {}),
});
emit({ peer: n.peer, webSockets: n.webSockets });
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
