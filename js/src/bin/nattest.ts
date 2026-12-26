/**
 * TS driver for the NAT test environment (PLANUNG 67 step 4b.6, D3):
 * `node nattest.ts run <node.json> [connect <peer> <multiaddr>]… [reach] [dial <peer> <multiaddr> [punch] [measure] | forward <peer> <multiaddr> <name> | find <peer> | watch]`
 * runs the node and prints `{"peer": …}`; connects to helpers, waits with `reach` until the
 * reachability is known (12.2) and prints `{"reach": …}`, dials the target (also over a relay
 * address), calls echo, tries hole punching (12.4, 4b.6b) and prints one JSON line. With
 * `measure` it prints `{"phase": "ready"}` before dialing and `{"phase": "relay"}` before hole
 * punching and each time waits for a line on stdin, so the environment can read its byte
 * counters (step 4b.7).
 * The node folders come from the Rust driver (`nattest init`).
 *
 * Connection manager (step 4f.8): `watch` prints every state of a peer (12.1) as
 * `{"state", "peer", "at"}` (`at` in Unix ms; a network change as `peer` `net` with the parts
 * reached) and takes commands from stdin, one per line, each
 * answered with one JSON line; the end of stdin stops the node. `find <peer>` is `watch` with
 * this first command:
 * - `find <peer>`: connects with nothing but the peer ID: `{"find", "start", "ms", "via"}`,
 *   `via` is `direct` or `relay`
 * - `conns <peer>`: the open connections to the peer: `{"at", "conns": [{"via", "addr"}]}`
 * - `echo <peer>`: calls echo, at most 5 s: `{"echo", "ms"}`
 * - `status <peer>`: the peer's `admin.status`: `{"status", "reach", "relays", "keep"}` with
 *   the held reservations and the state of each kept peer
 *
 * WebSocket (PLANUNG WS.6): the first line also names the URLs of the WebSocket listeners;
 * `ALLIGATOR_WS_IDLE_MS` shortens ping and dead time of the listeners; after the echo the dial
 * calls `admin.status`, with `ALLIGATOR_WS_QUIET_MS` stays quiet that long and calls echo
 * again, then closes gently and reports how long that took (`closeMs`). `seenAs` is the own
 * address in the target's `admin.peers` (behind a proxy from `Forwarded`, WS.7);
 * `ALLIGATOR_DIAL_TRIES` limits the dial attempts (default 150, 200 ms apart).
 *
 * QUIC (SPEC 3.2): this library has none, but the first line names the addresses for TCP, too;
 * `<multiaddr>` may be several with commas between them, which race; the dial reports what won as
 * `transport`.
 *
 * Port forwarding (SPEC 12.6): `forward <peer> <multiaddr> <name>` dials and passes every
 * connection to an own TCP port on to the target `name` of the peer: `{"forward": "127.0.0.1:…"}`,
 * then one line for each connection when it ends, `{"end": "ok"}` or the error. The end of stdin
 * stops the node.
 */
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { source } from "../api.ts";
import { equalBytes } from "../bytes.ts";
import { forwardTo } from "../forward.ts";
import { parsePeerIdText, peerIdText } from "../identity.ts";
import { mainlineTestOnly } from "../mainline-node.ts";
import { parseMultiaddr } from "../multiaddr.ts";
import { relayedConn, transportOf } from "../pool.ts";
import { closeRpcGracefully, invokeName, isCallError, remoteManifest, type RpcConn } from "../rpc.ts";
import { nodeCall, nodeConnect, nodeConns, nodeDial, nodeHolePunch, runNode, type RunningNode } from "../run.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emit = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);

let lastError = "";
async function dialRetry(n: RunningNode, peer: string, ma: string, tries: number): Promise<RpcConn | undefined> {
	for (let i = 0; i < tries; i++) {
		try {
			return await nodeDial(n, parsePeerIdText(peer), ma.split(",").map(parseMultiaddr));
		} catch (e) {
			lastError = e instanceof Error ? e.message : String(e);
			await sleep(200);
		}
	}
	return undefined;
}

let stdinLines: AsyncIterator<string> | undefined;
/** Prints the phase and waits for a line on stdin (measure, step 4b.7). */
async function pause(phase: string): Promise<void> {
	emit({ phase });
	stdinLines ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
	await stdinLines.next();
}

async function dial(n: RunningNode, peer: string, ma: string, punch: boolean, measure: boolean): Promise<number> {
	if (measure) await pause("ready");
	const t0 = Date.now();
	const conn = await dialRetry(n, peer, ma, Number(process.env.ALLIGATOR_DIAL_TRIES ?? 150)); // until the target's reservation holds
	if (!conn) {
		emit({ connected: false, error: lastError, failMs: Date.now() - t0 });
		return 1;
	}
	const out: Record<string, unknown> = { connected: true, connectMs: Date.now() - t0, transport: transportOf(conn), relayed: ma.includes("/alg-relay/"), addr: conn.sc.socket.remoteAddress };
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
		if (measure) await pause("relay");
		const t1 = Date.now();
		try {
			const d = await nodeHolePunch(n, conn);
			out.punchMs = Date.now() - t1;
			out.direct = true;
			out.directEcho = await invokeName(d, "echo", ["y"]).then(
				() => true,
				() => false,
			);
			out.directAddr = `${d.sc.socket.remoteAddress}:${d.sc.socket.remotePort}`;
			out.directTransport = "tcp"; // no QUIC in TypeScript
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

/** Passes connections to an own port on to the target `name` of the peer (12.6). */
async function forward(n: RunningNode, peer: string, ma: string, name: string): Promise<void> {
	const conn = await dialRetry(n, peer, ma, 150);
	if (!conn) return void emit({ error: lastError });
	const said = (e: unknown) => (isCallError(e) ? `${e.callCode} ${e.callMessage ?? ""}`.trim() : String(e));
	const server = createServer({ allowHalfOpen: true }, (s) => {
		void forwardTo(conn, name, s).then(() => emit({ end: "ok" }), (e: unknown) => emit({ end: said(e) }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	server.unref();
	emit({ forward: `127.0.0.1:${(server.address() as AddressInfo).port}` });
}

/** One command of `watch` (step 4f.8). */
async function command(n: RunningNode, line: string): Promise<unknown> {
	const [cmd, id] = line.trim().split(" ");
	const peer = parsePeerIdText(id ?? "");
	const via = (c: RpcConn) => (relayedConn(c) ? "relay" : "direct");
	const start = Date.now();
	if (cmd === "find") {
		try {
			const c = await nodeConnect(n, peer);
			return { find: true, start, ms: Date.now() - start, via: via(c) };
		} catch (e) {
			return { find: false, start, ms: Date.now() - start, error: e instanceof Error ? e.message : String(e) };
		}
	}
	if (cmd === "conns") {
		const conns = nodeConns(n, peer).map((c) => ({ via: via(c), addr: c.sc.socket.remoteAddress ?? null, out: c.sc.initiator }));
		return { at: start, conns };
	}
	if (cmd === "echo") {
		const echo = await nodeCall(n, peer, "echo", ["x"], { signal: AbortSignal.timeout(5_000) }).then(
			(v) => ({ echo: v === "x" }),
			(e: unknown) => ({ echo: false, error: e instanceof Error ? e.message : String(e) }),
		);
		return { ...echo, ms: Date.now() - start };
	}
	if (cmd === "status") {
		try {
			const s = (await nodeCall(n, peer, "admin.status")) as { reach?: string; addresses?: string[]; relays?: { reserved: boolean }[]; keep?: { peer: string; state: string }[] };
			return { status: true, reach: s.reach, addresses: s.addresses, relays: (s.relays ?? []).map((r) => r.reserved), keep: Object.fromEntries((s.keep ?? []).map((k) => [k.peer, k.state])) };
		} catch (e) {
			return { status: false, error: e instanceof Error ? e.message : String(e) };
		}
	}
	return { error: `unknown command ${cmd}` };
}

const args = process.argv.slice(2);
if (args[0] !== "run" || args.length < 2) {
	process.stderr.write("usage: nattest run <node.json> [connect <peer> <ma>]… [reach] [dial <peer> <ma> [punch] [measure] | forward <peer> <ma> <name> | find <peer> | watch]\n");
	process.exit(2);
}
const idle = Number(process.env.ALLIGATOR_WS_IDLE_MS ?? 0);
const watching = args.includes("watch") || args.includes("find");
const commands: string[] = [];
mainlineTestOnly(args[1]!);
const n = await runNode(args[1]!, {
	methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }],
	...(watching ? { onPeer: (peer, state) => emit({ state, peer: peerIdText(peer), at: Date.now() }), onNetChange: (parts) => emit({ state: parts.join("+"), peer: "net", at: Date.now() }) } : {}),
	...(idle > 0 ? { wsTimers: { idleMs: idle, deadMs: idle } } : {}),
});
emit({ peer: n.peer, addresses: n.addresses, webSockets: n.webSockets });
let dialed = false;
let code = 0;
for (let i = 2; i < args.length; ) {
	if (args[i] === "connect") {
		const c = await dialRetry(n, args[i + 1]!, args[i + 2]!, 100);
		// use it at once: a closed responder fetches our token only after our first message
		// (B7) and drops a silent connection after 10 s (8.10)
		const ok = c ? await remoteManifest(c).then(() => true, () => false) : false;
		if (!ok) process.stderr.write(`nattest: connect ${args[i + 2]} failed\n`);
		i += 3;
	} else if (args[i] === "reach") {
		// until the first check is done (E1: every 30 s), at most 90 s
		const t0 = Date.now();
		while (n.reach() === "unknown" && Date.now() - t0 < 90_000) await sleep(500);
		emit({ reach: n.reach() });
		i += 1;
	} else if (args[i] === "dial") {
		const [peer, ma] = [args[i + 1]!, args[i + 2]!];
		i += 3;
		const punch = args[i] === "punch";
		if (punch) i++;
		const measure = args[i] === "measure";
		if (measure) i++;
		code = await dial(n, peer, ma, punch, measure);
		dialed = true;
	} else if (args[i] === "forward") {
		await forward(n, args[i + 1]!, args[i + 2]!, args[i + 3]!);
		i += 4;
	} else if (args[i] === "find") {
		commands.push(`find ${args[i + 1]}`);
		i += 2;
	} else if (args[i] === "watch") {
		i += 1;
	} else {
		process.stderr.write(`nattest: unknown ${args[i]}\n`);
		process.exit(2);
	}
}
if (dialed) {
	await n.close();
	process.exit(code);
}
if (watching) {
	for (const line of commands) emit(await command(n, line));
	for await (const line of createInterface({ input: process.stdin })) if (line.trim()) emit(await command(n, line));
	await n.close();
	process.exit(0);
}
// serve until stdin ends, then stop cleanly (port mapping is deleted, D7)
process.stdin.resume();
process.stdin.once("end", () => {
	void n.close().then(() => process.exit(0));
});
