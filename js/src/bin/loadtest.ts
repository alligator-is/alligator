/**
 * TS driver for `interop/load.ts` (PLANUNG HL.2): how much two nodes manage.
 *
 *   node loadtest.ts serve <node.json>
 *       runs the node with `echo` (8, returns its argument), `data` (9, a source of <count> items
 *       of <size> bytes), `wait` (10, answers after <ms>) and `who` (11, the own peer ID), prints
 *       {"peer", "addresses"}; the end of stdin stops it
 *   node loadtest.ts run <node.json> <peer> <multiaddr> <what> <seconds>
 *       runs the node, measures against the peer and prints one JSON line. `what`:
 *       - `one`   echo with 16 bytes, one call after the other
 *       - `many`  the same, 64 calls at once
 *       - `data`  items of 60 KiB from `data`
 *       - `dial`  connect, first answer and close, one after the other
 *       - `flood` 1000 calls of `wait` at once with 16 KiB each: a peer that does not keep to the 64
 *         a node allows (the library itself would wait for a place)
 *       The answer is {"perSecond", "p50", "p99"} with the times in ms, for `data` {"mbPerSecond"}, for
 *       `flood` how many calls ended how: {"ok", "busy" (429), "other"}
 *   node loadtest.ts nodes <dir>
 *       runs the node of each <dir>/<n>/node.json, prints {"peers"}; then see loadtest-nodes.ts
 *   node loadtest.ts hold <profile> <appKey> <peer> <host>:<port> <n>
 *       opens n connections, each as another peer, prints {"open": n}, keeps them until stdin ends
 *   node loadtest.ts http-serve <cert.pem> <key.pem>
 *       HTTPS for comparison: /echo returns the body, /data?n=<count> that many blocks of 60 KiB;
 *       HTTP/2 and HTTP/1.1; prints {"port"}
 *   node loadtest.ts http-run <cert.pem> <port> <1|2> <what> <seconds>
 *       the same measurements over HTTP/1.1 (as many connections as calls) or HTTP/2 (one connection)
 *
 * Same in go/cmd/loadtest (without `flood` and `hold`) and rust/src/bin/loadtest (without `flood` and
 * `http-…`); both also print the addresses for QUIC and know `steady`, 200 calls per second, `again` and
 * `first`: a new connection until the first answer, to a peer one knows and to one never met.
 */
import { readFileSync } from "node:fs";
import { connect as h2connect, createSecureServer, type ClientHttp2Session } from "node:http2";
import { Agent, request } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { source } from "../api.ts";
import { CODE } from "../callstate.ts";
import { parsePeerIdText, type Profile } from "../identity.ts";
import { parseMultiaddr } from "../multiaddr.ts";
import { closeRpcGracefully, createService, invokeName, isCallError, remoteManifest, serveRpc, type RpcConn } from "../rpc.ts";
import { nodeDial, runNode, type RunningNode } from "../run.ts";
import { connectHello } from "../transport.ts";
import { loadMethods, serveNodes } from "./loadtest-nodes.ts";

/** An item has to fit into one message (at most 65 519 bytes, SPEC 5). */
const BLOCK = 61_440;
const AT_ONCE = 64;
const SMALL = new Uint8Array(16).fill(7);
const emit = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);

/** Calls `call` again and again on so many tracks at once for this time and reports how long each took. */
async function measure(seconds: number, atOnce: number, call: () => Promise<unknown>): Promise<unknown> {
	const times: number[] = [];
	const start = performance.now();
	const end = start + seconds * 1000;
	const track = async () => {
		for (let from = performance.now(); from < end; ) {
			await call();
			const now = performance.now();
			times.push(now - from);
			from = now;
		}
	};
	await Promise.all(Array.from({ length: atOnce }, track));
	const took = (performance.now() - start) / 1000;
	times.sort((a, b) => a - b);
	return { perSecond: times.length / took, p50: times[Math.floor(times.length * 0.5)], p99: times[Math.floor(times.length * 0.99)] };
}

/** Reads one stream until the time is over; `bytes` yields the size of each piece. */
async function measureData(seconds: number, bytes: AsyncIterable<number>): Promise<unknown> {
	let sum = 0;
	let start = 0;
	for await (const n of bytes) {
		const now = performance.now();
		if (start === 0) start = now; // the first piece only starts the clock
		else sum += n;
		if (now - start >= seconds * 1000) break;
	}
	return { mbPerSecond: sum / 1e6 / ((performance.now() - start) / 1000) };
}

/** Ends with stdin. */
const untilEnd = () =>
	new Promise<void>((r) => {
		process.stdin.resume();
		process.stdin.once("end", () => r());
	});

async function serve(path: string): Promise<void> {
	const n = await runNode(path, { methods: loadMethods(() => n.peer) });
	emit({ peer: n.peer, addresses: n.addresses });
	await untilEnd();
	await n.close();
}

/** Dials until it works, at most 10 s: behind a relay the peer needs a moment for its reservation. */
async function dialRetry(n: RunningNode, peer: string, ma: string): Promise<RpcConn> {
	for (let i = 0; ; i++) {
		try {
			return await nodeDial(n, parsePeerIdText(peer), [parseMultiaddr(ma)]);
		} catch (e) {
			if (i === 50) throw e;
			await new Promise((r) => setTimeout(r, 200));
		}
	}
}

async function run(path: string, peer: string, ma: string, what: string, seconds: number): Promise<void> {
	const n = await runNode(path);
	const c = await dialRetry(n, peer, ma);
	const echo = () => invokeName(c, "echo", [SMALL]);
	await echo(); // the peer fetches the token, both sides know the methods
	if (what === "one") emit(await measure(seconds, 1, echo));
	else if (what === "many") emit(await measure(seconds, AT_ONCE, echo));
	else if (what === "data") {
		const s = source(c, "data", [BLOCK, 1_000_000]);
		const sizes = async function* () {
			for await (const v of s) yield (v as Uint8Array).length;
		};
		emit(await measureData(seconds, sizes()));
	} else if (what === "flood") {
		c.maxOutbound = 1000;
		const count = { ok: 0, busy: 0, other: 0 };
		const end = performance.now() + seconds * 1000;
		const big = new Uint8Array(16_384);
		// so long that even a Rust node without optimization reads the next 64 before these are done
		const ms = 500;
		const track = async () => {
			while (performance.now() < end)
				await invokeName(c, "wait", [ms, big]).then(
					() => count.ok++,
					(e) => (isCallError(e) && e.callCode === CODE.tooMany ? count.busy++ : count.other++),
				);
		};
		await Promise.all(Array.from({ length: 1000 }, track));
		emit(count);
	} else if (what === "dial") {
		await closeRpcGracefully(c);
		const target = parseMultiaddr(ma);
		const id = parsePeerIdText(peer);
		emit(
			await measure(seconds, 1, async () => {
				const d = await nodeDial(n, id, [target]);
				await invokeName(d, "echo", [SMALL]);
				await closeRpcGracefully(d);
			}),
		);
	} else throw new Error(`unknown measurement ${what}`);
	await n.close();
}

async function hold(profile: Profile, appKey: string, peer: string, at: string, count: number): Promise<void> {
	const i = at.lastIndexOf(":");
	const addr = { host: at.slice(0, i), port: Number(at.slice(i + 1)) };
	const service = createService([]);
	const conns: RpcConn[] = [];
	for (let k = 0; k < count; k++) {
		const seed = crypto.getRandomValues(new Uint8Array(32));
		const sc = await connectHello(addr, { profile, appKey, seed, remote: parsePeerIdText(peer) }, { features: 1n, manifestHash: service.manifestHash, tokenRefs: [] });
		const c = serveRpc(sc, service, {});
		await remoteManifest(c); // the one thing that needs no right
		conns.push(c);
	}
	emit({ open: conns.filter((c) => !c.closed).length });
	await untilEnd();
}

function httpHandler(req: IncomingMessage, res: ServerResponse): void {
	const url = new URL(req.url!, "https://localhost");
	if (url.pathname === "/echo") {
		const parts: Buffer[] = [];
		req.on("data", (d: Buffer) => parts.push(d)).on("end", () => res.end(Buffer.concat(parts)));
		return;
	}
	const block = Buffer.alloc(BLOCK);
	let left = Number(url.searchParams.get("n"));
	const more = () => {
		while (left > 0 && !res.destroyed) {
			left--;
			if (!res.write(block)) return void res.once("drain", more);
		}
		res.end();
	};
	more();
}

async function httpServe(cert: string, key: string): Promise<void> {
	const s = createSecureServer({ cert: readFileSync(cert), key: readFileSync(key), allowHTTP1: true, minVersion: "TLSv1.3" }, httpHandler as never);
	s.on("sessionError", () => {}).on("error", () => {});
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	emit({ port: (s.address() as { port: number }).port });
	await untilEnd();
}

type HttpCall = (path: string, body: Uint8Array | undefined) => Promise<AsyncIterable<Uint8Array>>;

/** A POST over HTTP/2, all on one connection. */
const http2Call =
	(session: ClientHttp2Session): HttpCall =>
	async (path, body) => {
		const s = session.request({ ":path": path, ":method": body ? "POST" : "GET" });
		s.on("error", () => {});
		s.end(body);
		return s;
	};

/** A POST over HTTP/1.1; the agent keeps the connections. */
const http1Call =
	(port: number, ca: Buffer, agent: Agent): HttpCall =>
	(path, body) =>
		new Promise((resolve, reject) => {
			const r = request({ host: "127.0.0.1", servername: "localhost", port, ca, agent, path, method: body ? "POST" : "GET" }, resolve);
			r.on("error", reject);
			r.end(body);
		});

async function httpRun(cert: string, port: number, version: string, what: string, seconds: number): Promise<void> {
	const ca = readFileSync(cert);
	const open = () => {
		if (version === "1") {
			const agent = new Agent({ keepAlive: true, maxSockets: AT_ONCE });
			return { call: http1Call(port, ca, agent), close: () => agent.destroy() };
		}
		const session = h2connect(`https://127.0.0.1:${port}`, { ca, servername: "localhost" });
		session.on("error", () => {});
		return { call: http2Call(session), close: () => session.destroy() };
	};
	const echo = async (call: HttpCall) => {
		let n = 0;
		for await (const d of await call("/echo", SMALL)) n += d.length;
		if (n !== SMALL.length) throw new Error(`echo returned ${n} bytes`);
	};
	const { call, close } = open();
	await echo(call);
	if (what === "one") emit(await measure(seconds, 1, () => echo(call)));
	else if (what === "many") emit(await measure(seconds, AT_ONCE, () => echo(call)));
	else if (what === "data") {
		const sizes = async function* () {
			for await (const d of await call("/data?n=1000000", undefined)) yield d.length;
		};
		emit(await measureData(seconds, sizes()));
	} else if (what === "dial")
		emit(
			await measure(seconds, 1, async () => {
				const o = open();
				await echo(o.call);
				o.close();
			}),
		);
	else throw new Error(`unknown measurement ${what}`);
	close();
}

const [mode, ...a] = process.argv.slice(2);
if (mode === "serve" && a.length === 1) await serve(a[0]!);
else if (mode === "run" && a.length === 5) await run(a[0]!, a[1]!, a[2]!, a[3]!, Number(a[4]));
else if (mode === "nodes" && a.length === 1) await serveNodes(a[0]!);
else if (mode === "hold" && a.length === 5) await hold(a[0] as Profile, a[1]!, a[2]!, a[3]!, Number(a[4]));
else if (mode === "http-serve" && a.length === 2) await httpServe(a[0]!, a[1]!);
else if (mode === "http-run" && a.length === 5) await httpRun(a[0]!, Number(a[1]), a[2]!, a[3]!, Number(a[4]));
else {
	process.stderr.write("usage: loadtest serve <node.json> | run <node.json> <peer> <multiaddr> one|many|data|dial|flood <seconds> | nodes <dir> | hold <profile> <appKey> <peer> <host>:<port> <n> | http-serve <cert> <key> | http-run <cert> <port> 1|2 <what> <seconds>\n");
	process.exit(2);
}
process.exit(0);
