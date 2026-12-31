/**
 * Interop (acceptance of phases 1 and 1b per PLANUNG 3.2 and 3.3): starts the test peers in
 * TypeScript, Go and Rust and connects each language as client to each as server
 * (9 combinations), in the profiles classic and pq. Per combination four checks run:
 *
 * - Calls: server level 0, client level 1, both apply level 1. echo with
 *   various values, 404, 400, $describe, callback from the responder to the initiator,
 *   100 × echo and 50 concurrent calls (batched).
 * - Bytes level 0 and bytes level 1: the client goes through a counting proxy (light
 *   version of the proxy from SPEC A.4), without token-refs, with echo("hi") cold and warm.
 *   Expected in profile classic: handshake 222 bytes and echo warm 26/24 bytes (level 0);
 *   498 bytes and 82/82 bytes (level 1). In profile pq the client initially knows no
 *   key: first contact 9632 bytes (fetch and setup with static-ek-i), then a
 *   second setup in the normal case with 4720 bytes; level 1: 10180 and 4994 bytes. echo warm
 *   as with classic (SPEC 4.1).
 * - Negative: wrong appKey, wrong peer ID, metadata level 2 (not defined,
 *   SPEC 4) and the respective other profile fail; the server keeps answering afterwards.
 * - Phase 2 (acceptance PLANUNG 4.3, methods in js/src/bin/phase2.ts): source and sink with
 *   10 000 items, duplex echo with 1000, NOTIFY, cancel in the middle of a burst, cancel storm
 *   with 100 streams, slow reader (the sender stops at 16 or 24 items),
 *   65 concurrent calls (exactly one gets 429).
 * - Stream bytes: 100 × "hi" in a source stream through the counting proxy, as the
 *   difference to 0 items: Noise messages and bytes server → client.
 * - Fast data (SPEC 5.7, methods in js/src/bin/fast.ts): items and NOTIFYs of methods with
 *   `delivery: "fast"`; over TCP they take the usual way. With datagrams: interop/quic.ts.
 *
 * In addition, per server with raw frames from TypeScript: a credit violation (17 items without
 * credit) yields ERROR 400; after a cancel exactly one final ERROR 499 arrives,
 * after which the reissued ID carries only frames of the new call. And in profile classic
 * a load check of the limits from S1 with the defaults (SPEC 9.2): 12 handshakes
 * at once → 10 accepted (10/s per IP); one second later 6 more → 16 open;
 * the 17th connection from the same IP is rejected; after closing it works again.
 *
 * Access (acceptance PLANUNG 3.4, profile classic): the admin (TypeScript) issues a token
 * with right("echo") for the client; every server runs in closed mode with this root,
 * every client presents it. Per combination: without a token the server closes after the deadline,
 * with the token in HELLO (fetched via $token) echo is allowed and callback 403, and a token
 * presented later with $present lets a deferred call through.
 *
 * Phase 3 acceptance (PLANUNG 5.3, profile classic): per combination the example from SPEC 8.9
 * (token with group("admins") and right("echo"), at the server group_prefix/group_right,
 * contacts.put and lb.addrs allowed, callback 403); a token with `!=` (Datalog v3.1) is
 * rejected by every server, closed without manifest and written to the audit log with
 * the same result; a warm connection with a token costs at most 18 bytes more in the
 * handshake and no extra message. Per server: without a token with the default deadline
 * at most 10 s until closing, no manifest.
 *
 * Node from node.json (PLANUNG 3b.0, profile classic): every server starts only with
 * `--config` (root, access.datalog with group rights, admissionS 1); every client checks
 * the example from 8.9 and the short deadline without a token; afterwards the token is in
 * `tokens/` (two with the admin token) and the entries in `audit/` next to the file. Then every client queries
 * the admin API with a token `right_prefix("admin.")` (3b.1); the answers of all
 * servers and clients must be the same. Writing (3b.2, `adminRemote: true`): with the
 * prefix token admin.roots.* and admin.config.set are forbidden (403), with a token that
 * names them individually with right("…") they are allowed; the lines of all clients are the same. After a
 * restart the changes are in node.json and access.datalog and stay in effect.
 * Local transport (3b.3): every server additionally listens on a named pipe or a
 * Unix socket; every client adds a root there without a token and removes it again,
 * after the restart, with the same line in all languages. The same line contains (3b.4) the
 * hash of `$describe` and the violation of the schema of `admin.config.set`.
 *
 * Scope per root (PLANUNG BR1–BR9, profile classic): every server starts from a node.json whose
 * only root is a partner root with a scope; every client presents the example token of 8.9 from
 * this root. With all needed prefixes and the group "admins" the example passes; without "echo"
 * among the prefixes echo fails (403), without the group in the scope the group right for
 * contacts.put does not count. The same line in all languages.
 *
 * At the end interop/admin.ts: the command `alligator` (Rust binary) against fresh nodes in
 * all three languages and the Phase 3b acceptance.
 * Then interop/balance.ts: a caller in each language distributes calls over providers in all
 * three languages (PLANUNG 4e.4), interop/invite.ts: a node in each language accepts an
 * invitation of a peer in each language (PLANUNG 4c.4), interop/devices.ts: own devices
 * with three real nodes (PLANUNG 4c.6b), interop/keys.ts: the network key that
 * renews itself (PLANUNG GS.5), interop/websocket.ts: WebSocket between
 * all three languages, directly and over a relay (PLANUNG WS.6), interop/quic.ts: QUIC between
 * Go and Rust (PLANUNG QU4.3), interop/quic-nodes.ts: their nodes over QUIC, and those in TypeScript that have none (PLANUNG QU4.5), interop/dht.ts: the UDP service of the own DHT, each language asks each (PLANUNG 4d.3), interop/partner.ts: mandates for partners (SPEC 8.13), interop/app-key.ts: the app key
 * from a file (PLANUNG AK.1), interop/describe.ts: languages of $describe (PLANUNG MB.2),
 * and last interop/forward.ts: port forwarding (PLANUNG PW).
 *
 * Run from the project directory:
 *
 *   node interop/run.ts
 *
 * Needs `go` and `cargo` in the PATH; builds the peers and the binary `alligator` first.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fromHex, toHex } from "../js/src/bytes.ts";
import { decodeSequence, decodeValue } from "../js/src/cbor.ts";
import { auditEntryFromValue } from "../js/src/audit.ts";
import { decodeFrames, encodeFrames, type Frame } from "../js/src/frames.ts";
import { connectHello, recv, send } from "../js/src/transport.ts";
import { createIdentity, parsePeerIdText, peerIdText } from "../js/src/identity.ts";
import { createRoot, inspectToken, issueToken, rootIdEd25519, rootIdText, signRevocation, tokenText, type IssuedToken } from "../js/src/roots.ts";
import { loadBiscuit, tokenPrecheck } from "../js/src/biscuit.ts";
import { servePkarrRelay } from "../js/src/pkarr-relay.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const SERVER_SEED = "02".repeat(32);
const CLIENT_SEED = "01".repeat(32);
type Profile = "classic" | "pq";
const otherPeer = (p: Profile) => peerIdText(createIdentity(fromHex("03".repeat(32)), p).peerId);

type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/peer${exe}`, "./cmd/peer"], "go"],
		["go", ["build", "-o", `bin/alligator-node${exe}`, "./cmd/alligator-node"], "go"],
		["go", ["build", "-o", `bin/nattest${exe}`, "./cmd/nattest"], "go"],
		["go", ["build", "-o", `bin/dhttest${exe}`, "./cmd/dhttest"], "go"],
		["cargo", ["build", "--quiet", "--bins"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

function command(lang: Lang): [string, string[]] {
	if (lang === "ts") return [process.execPath, [root + "js/src/bin/peer.ts"]];
	if (lang === "go") return [root + `go/bin/peer${exe}`, []];
	return [root + `target/debug/peer${exe}`, []];
}

type Server = { child: ChildProcess; host: string; port: number; peerId: string; profile: Profile; mdnsPort?: number };

async function startServer(lang: Lang, profile: Profile, tokens: number, extra: string[] = [], seed = SERVER_SEED): Promise<Server> {
	const [cmd, base] = command(lang);
	const child = spawn(cmd, [...base, "--listen", "127.0.0.1:0", "--seed", seed, "--profile", profile, "--level", "0", "--tokens", String(tokens), ...extra], { stdio: ["ignore", "pipe", "inherit"] });
	const line = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", () => reject(new Error(`${lang} server exited`)));
	});
	const [, addr, peerId, ...rest] = line.split(" ");
	const i = addr!.lastIndexOf(":");
	const mdns = rest.find((x) => x.startsWith("mdns="));
	return { child, host: addr!.slice(0, i), port: Number(addr!.slice(i + 1)), peerId: peerId!, profile, mdnsPort: mdns ? Number(mdns.slice(5)) : undefined };
}

type Run = { code: number | null; out: string };

/** Starts a client (asynchronously, so the proxy keeps running in the same process). */
function runClient(lang: Lang, port: number, args: string[], timeoutMs = 30_000, connectAs = `127.0.0.1:${port}`): Promise<Run> {
	const [cmd, base] = command(lang);
	const child = spawn(cmd, [...base, "--connect", connectAs, "--seed", CLIENT_SEED, ...args]);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const timer = setTimeout(() => {
		out += " (timeout in run.ts)";
		child.kill();
	}, timeoutMs);
	return new Promise((resolve) =>
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code, out: out.trim() });
		}),
	);
}

type Proxy = { port: number; c2s: number[]; s2c: number[]; close: () => void };

/** Counts the size of each Noise message (2 bytes length + content) in both directions. */
async function startProxy(target: Server): Promise<Proxy> {
	const p: Proxy = { port: 0, c2s: [], s2c: [], close: () => {} };
	const sockets: Socket[] = [];
	const counter = (sizes: number[]) => {
		let buf = Buffer.alloc(0);
		return (d: Buffer) => {
			buf = Buffer.concat([buf, d]);
			while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
				const n = 2 + buf.readUInt16BE(0);
				sizes.push(n);
				buf = buf.subarray(n);
			}
		};
	};
	const server = createServer((client) => {
		const upstream = connect(target.port, target.host);
		sockets.push(client, upstream);
		const up = counter(p.c2s);
		const down = counter(p.s2c);
		client.on("data", (d: Buffer) => (up(d), upstream.write(d)));
		upstream.on("data", (d: Buffer) => (down(d), client.write(d)));
		client.on("end", () => upstream.end());
		upstream.on("end", () => client.end());
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	p.port = (server.address() as AddressInfo).port;
	p.close = () => {
		for (const s of sockets) s.destroy();
		server.close();
	};
	return p;
}

type Cell = { ok: boolean; text: string; detail?: string };

async function checkCalls(client: Lang, s: Server): Promise<Cell> {
	const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", s.profile, "--level", "1"]);
	const ok = r.code === 0 && r.out === "ok level=1";
	return { ok, text: ok ? "ok" : "ERROR", detail: r.out };
}

/**
 * Byte count per PLANUNG 3.2: handshake and echo("hi") warm. In profile pq: first
 * contact over two connections (fetch, then setup), then a second setup.
 */
async function checkBytes(client: Lang, s: Server, level: number, handshake: number, call: number, done: number, warmHandshake = 0): Promise<Cell> {
	const p = await startProxy(s);
	try {
		const r = await runClient(client, p.port, ["--remote", s.peerId, "--profile", s.profile, "--level", String(level), "--tokens", "0", "--measure"]);
		await new Promise((res) => setTimeout(res, 50)); // last bytes through the proxy
		const pq = s.profile === "pq";
		const n = pq ? 2 : 1; // handshake messages per direction before the calls
		const hs = p.c2s.slice(0, n).reduce((x, y) => x + y, 0) + p.s2c.slice(0, n).reduce((x, y) => x + y, 0);
		const last = pq ? -2 : -1;
		const warm = [p.c2s.at(last) ?? 0, p.s2c.at(last) ?? 0];
		const again = pq ? (p.c2s.at(-1) ?? 0) + (p.s2c.at(-1) ?? 0) : 0;
		const count = pq ? 6 : 4;
		const ok = r.code === 0 && r.out === `ok level=${level}` && p.c2s.length === count && p.s2c.length === count && hs === handshake && warm[0] === call && warm[1] === done && again === warmHandshake;
		return { ok, text: `${hs}${pq ? `+${again}` : ""} ${warm[0]}/${warm[1]}`, detail: `${r.out}; out ${p.c2s.join(",")}; back ${p.s2c.join(",")}` };
	} finally {
		p.close();
	}
}

async function checkNegative(client: Lang, s: Server): Promise<Cell> {
	const p = ["--profile", s.profile];
	const wrongKey = await runClient(client, s.port, ["--remote", s.peerId, ...p, "--app-key", "falsch", "--measure"], 15_000);
	const wrongPeer = await runClient(client, s.port, ["--remote", otherPeer(s.profile), ...p, "--measure"], 15_000);
	const level2 = await runClient(client, s.port, ["--remote", s.peerId, ...p, "--level", "2", "--measure"], 15_000);
	const other: Profile = s.profile === "pq" ? "classic" : "pq";
	const wrongProfile = await runClient(client, s.port, ["--remote", otherPeer(other), "--profile", other, "--measure"], 15_000);
	// a new window for the handshake rate (9.2: 10 per second and IP): in profile pq this is the ninth to
	// eleventh connection since "Fast data" of the client before
	await new Promise((r) => setTimeout(r, 1100));
	const after = await runClient(client, s.port, ["--remote", s.peerId, ...p, "--measure"]);
	const failed = (r: Run) => r.code !== 0 && !r.out.includes("(timeout in run.ts)");
	const ok = failed(wrongKey) && failed(wrongPeer) && failed(level2) && failed(wrongProfile) && after.code === 0;
	return { ok, text: ok ? "ok" : "ERROR", detail: `appKey: ${wrongKey.out}; peer ID: ${wrongPeer.out}; level 2: ${level2.out}; profile: ${wrongProfile.out}; after: ${after.out}` };
}

async function checkPhase2(client: Lang, s: Server): Promise<Cell> {
	// New window for the handshake rate (9.2: 10 per second and IP): "Negative" before
	// needs up to ten handshakes in profile pq, fast clients (Go) manage that in
	// under a second, and the server would rightly reject phase 2.
	await new Promise((r) => setTimeout(r, 1100));
	const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", s.profile, "--phase2"], 90_000);
	const ok = r.code === 0 && r.out === "ok phase2";
	return { ok, text: ok ? "ok" : "ERROR", detail: r.out };
}

/** Fast data without datagrams (5.7): over TCP everything goes the usual way, and nothing is missing. */
async function checkFast(client: Lang, s: Server): Promise<Cell> {
	const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", s.profile, "--fast"], 30_000);
	const ok = r.code === 0 && r.out === "ok fast datagrams=false missing=0 pieces=56 late=0 paced=200";
	return { ok, text: ok ? "ok" : "ERROR", detail: r.out };
}

/** Limit for 100 items "hi": the credits allow 16 + 8 per CREDIT, batched. */
const MAX_STREAM_MESSAGES = 20;

async function checkStreamBytes(client: Lang, s: Server): Promise<Cell> {
	const run = async (n: number) => {
		const p = await startProxy(s);
		try {
			const r = await runClient(client, p.port, ["--remote", s.peerId, "--profile", s.profile, "--tokens", "0", "--his", String(n)]);
			await new Promise((res) => setTimeout(res, 50));
			return { r, msgs: p.s2c.length, bytes: p.s2c.reduce((x, y) => x + y, 0), up: p.c2s.length };
		} finally {
			p.close();
		}
	};
	const a = await run(0);
	const b = await run(100);
	const msgs = b.msgs - a.msgs;
	const ok = a.r.code === 0 && b.r.code === 0 && b.r.out === "ok his" && msgs > 0 && msgs <= MAX_STREAM_MESSAGES;
	return { ok, text: `${msgs} msgs ${b.bytes - a.bytes} B`, detail: `${a.r.out} / ${b.r.out}; messages ${a.msgs} → ${b.msgs}, back ${a.up} → ${b.up}` };
}

/** Checks with raw frames against a server (the client is always TypeScript). */
async function checkRaw(s: Server): Promise<Cell> {
	const sc = await connectHello({ host: s.host, port: s.port }, { profile: s.profile, appKey: "interop", seed: fromHex(CLIENT_SEED), remote: parsePeerIdText(s.peerId) }, { features: 0n, tokenRefs: [] });
	const pending: Frame[] = [];
	const next = async (): Promise<Frame> => {
		while (pending.length === 0) {
			const msg = await Promise.race([recv(sc), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000))]);
			pending.push(...decodeFrames(msg));
		}
		return pending.shift()!;
	};
	const notes: string[] = [];
	try {
		// Credit violation: CALL to stuck (sink, never reads) and 17 items without credit
		send(sc, encodeFrames([{ type: "call", id: 1, method: 19, args: [] }, ...Array.from({ length: 17 }, (_, i): Frame => ({ type: "item", id: 1, value: i }))]));
		let f = await next();
		while (f.type === "credit") f = await next();
		if (f.type !== "error" || f.id !== 1 || f.code !== 400) return { ok: false, text: "ERROR", detail: `credit violation: ${JSON.stringify(f)}` };
		notes.push("400");
		// Cancel: read ticks up to the end of the window, then ERROR 499
		send(sc, encodeFrames([{ type: "call", id: 1, method: 14, args: [] }]));
		let items = 0;
		while (items < 16) {
			f = await next();
			if (f.type !== "item" || f.id !== 1) return { ok: false, text: "ERROR", detail: `ticks: ${JSON.stringify(f)}` };
			items++;
		}
		send(sc, encodeFrames([{ type: "error", id: 1, code: 499 }]));
		let late = 0;
		for (f = await next(); f.type === "item"; f = await next()) late++;
		if (f.type !== "error" || f.id !== 1 || f.code !== 499) return { ok: false, text: "ERROR", detail: `cancel: ${JSON.stringify(f)}` };
		notes.push(`499 after ${late} late items`);
		// the same ID again right away: only frames of the new call (5 × "hi", DONE 5)
		send(sc, encodeFrames([{ type: "call", id: 1, method: 18, args: [5] }]));
		const got: Frame[] = [];
		do got.push((f = await next()));
		while (f.type !== "done" && f.type !== "error");
		const clean = got.length === 6 && got.slice(0, 5).every((x) => x.type === "item" && x.id === 1 && x.value === "hi") && f.type === "done" && f.result === 5;
		if (!clean) return { ok: false, text: "ERROR", detail: `new ID: ${JSON.stringify(got)}` };
		notes.push("new ID ok");
		return { ok: true, text: "ok", detail: notes.join(", ") };
	} catch (e) {
		return { ok: false, text: "ERROR", detail: `${notes.join(", ")}: ${(e as Error).message}` };
	} finally {
		sc.socket.destroy();
	}
}

/** Load check of the connection limits (S1) with different peer IDs from 127.0.0.1. */
async function checkLoad(s: Server): Promise<Cell> {
	const remote = parsePeerIdText(s.peerId);
	const open: Array<{ socket: { destroy(): void } }> = [];
	let seedNo = 0x10;
	const dial = async (n: number) => {
		const res = await Promise.allSettled(
			Array.from({ length: n }, () => connectHello({ host: s.host, port: s.port }, { profile: s.profile, appKey: "interop", seed: new Uint8Array(32).fill(seedNo++), remote }, { features: 0n, tokenRefs: [] })),
		);
		for (const r of res) if (r.status === "fulfilled") open.push(r.value);
		return res.filter((r) => r.status === "fulfilled").length;
	};
	const pause = () => new Promise((res) => setTimeout(res, 1100)); // new window for 10/s
	try {
		await pause();
		const burst = await dial(12);
		await pause();
		const more = await dial(6);
		await pause();
		const over = await dial(1);
		for (const c of open.splice(0)) c.socket.destroy();
		await pause();
		const again = await dial(1);
		const ok = burst === 10 && more === 6 && over === 0 && again === 1;
		return { ok, text: ok ? "ok" : "ERROR", detail: `12 at once → ${burst}, then 6 → ${more}, the 17th → ${over}, after closing → ${again}` };
	} finally {
		for (const c of open) c.socket.destroy();
	}
}

build();
const checks = ["Calls", "Bytes level 0", "Bytes level 1", "Negative", "Phase 2", "Stream bytes", "Fast data"];
const raw: Array<{ profile: Profile; server: Lang; cell: Cell; load?: Cell }> = [];
const profiles: Profile[] = process.argv.includes("--classic") ? ["classic"] : process.argv.includes("--pq") ? ["pq"] : ["classic", "pq"];
const rows: Array<{ profile: Profile; server: Lang; client: Lang; cells: Cell[] }> = [];
for (const profile of profiles) {
	for (const server of langs) {
		const withTokens = await startServer(server, profile, 1);
		const noTokens = await startServer(server, profile, 0);
		try {
			raw.push({ profile, server, cell: await checkRaw(noTokens), load: profile === "classic" ? await checkLoad(noTokens) : undefined });
			for (const client of langs) {
				const pq = profile === "pq";
				rows.push({
					profile,
					server,
					client,
					cells: [
						await checkCalls(client, withTokens),
						pq ? await checkBytes(client, noTokens, 0, 9632, 26, 24, 4720) : await checkBytes(client, noTokens, 0, 222, 26, 24),
						pq ? await checkBytes(client, noTokens, 1, 10180, 82, 82, 4994) : await checkBytes(client, noTokens, 1, 498, 82, 82),
						await checkNegative(client, withTokens),
						await checkPhase2(client, withTokens),
						await checkStreamBytes(client, noTokens),
						await checkFast(client, withTokens),
					],
				});
			}
		} finally {
			withTokens.child.kill();
			noTokens.child.kill();
		}
	}
}

/** `--token` for the test peers: hex in profile classic, the text form with seal and key in profile pq (11.2). */
const tokArg = (t: IssuedToken) => (t.seal ? tokenText(t) : toHex(t.token));

// Access (PLANUNG 3.4): token from the admin in TypeScript, in both profiles.
const accessRows: Array<{ profile: Profile; server: Lang; client: Lang; cell: Cell }> = [];
// Audit log (PLANUNG 3.6): files of each server from the access part, read with TypeScript.
const auditRows: Array<{ profile: Profile; server: Lang; cell: Cell }> = [];
// Revocation (PLANUNG 3.5): the server polls the client every 300 ms; afterwards echo 403.
const revokeRows: Array<{ profile: Profile; server: Lang; client: Lang; cell: Cell }> = [];
for (const prof of profiles) {
	const adminRoot = createRoot(fromHex("07".repeat(32)), prof);
	const holder = createIdentity(fromHex(CLIENT_SEED), prof).peerId;
	const issued = await issueToken(adminRoot, { holder, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) });
	for (const server of langs) {
		const auditDir = mkdtempSync(join(tmpdir(), `alligator-audit-${server}-`));
		const s = await startServer(server, prof, 0, ["--root", toHex(adminRoot.rootId), "--admission-ms", "300", "--audit", auditDir]);
		try {
			for (const client of langs) {
				const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", prof, "--token", tokArg(issued)]);
				const ok = r.code === 0 && r.out === "ok access";
				accessRows.push({ profile: prof, server, client, cell: { ok, text: ok ? "ok" : "ERROR", detail: r.out } });
			}
		} finally {
			s.child.kill();
		}
		auditRows.push({ profile: prof, server, cell: checkAudit(auditDir, langs.length) });
		rmSync(auditDir, { recursive: true, force: true });
	}
	// Each combination needs its own token: the server already knows the earlier revocations.
	let seq = 0;
	for (const server of langs) {
		const s = await startServer(server, prof, 0, ["--root", toHex(adminRoot.rootId), "--admission-ms", "300", "--poll-ms", "300"]);
		try {
			for (const client of langs) {
				const it = await issueToken(adminRoot, { holder, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) });
				const revocationId = (await inspectToken(it.token, adminRoot.rootId)).blocks[0]!.revocationId;
				const entry = signRevocation(adminRoot, ++seq, revocationId, Math.floor(Date.now() / 1000) + 86_400);
				const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", prof, "--token", tokArg(it), "--root", toHex(adminRoot.rootId), "--revocation", toHex(entry)]);
				const ok = r.code === 0 && r.out === "ok revoked";
				revokeRows.push({ profile: prof, server, client, cell: { ok, text: ok ? "ok" : "ERROR", detail: r.out } });
			}
		} finally {
			s.child.kill();
		}
	}
}

/** Size of the handshake in profile classic, level 0, without tokens (byte count above). */
const CLASSIC_HANDSHAKE = 222;
/** In profile pq: first contact (fetch and setup), level 0, without tokens. */
const PQ_HANDSHAKE = 9632;

// Phase 3 acceptance (PLANUNG 5.3), in both profiles.
const acceptRows: Array<{ profile: Profile; server: Lang; client: Lang; cells: Cell[] }> = [];
const closedRows: Array<{ profile: Profile; server: Lang; cell: Cell }> = [];
const v31Results: Array<{ profile: Profile; server: Lang; details: string[] }> = [];
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
for (const prof of profiles) {
	const adminRoot = createRoot(fromHex("07".repeat(32)), prof);
	const holder = createIdentity(fromHex(CLIENT_SEED), prof).peerId;
	const expires = new Date(Date.now() + 30 * 86_400_000);
	const example = await issueToken(adminRoot, { holder, groups: ["admins"], rights: ["echo"], expires });
	const plain = await issueToken(adminRoot, { holder, rights: ["echo"], expires });
	// An attenuation does not change block 0: the seal stays valid (8.11).
	const v31: IssuedToken = { ...plain, token: await attenuateRaw(plain.token, adminRoot.rootId, 'check if method($m), $m != "callback";') };
	if (!(() => { try { tokenPrecheck(v31.token); return false; } catch { return true; } })()) throw new Error("token with != passes the precheck");
	const accessText = 'group_prefix("admins", "contacts.");\ngroup_right("admins", "lb.addrs");';
	for (const server of langs) {
		const auditDir = mkdtempSync(join(tmpdir(), `alligator-accept-${server}-`));
		const s = await startServer(server, prof, 0, ["--root", toHex(adminRoot.rootId), "--admission-ms", "300", "--access", accessText, "--audit", auditDir]);
		try {
			for (const client of langs) {
				await sleep(1100); // new window for the handshake rate (9.2)
				const base = ["--remote", s.peerId, "--profile", prof];
				const ex = await runClient(client, s.port, [...base, "--token", tokArg(example), "--example"]);
				const exCell = { ok: ex.code === 0 && ex.out === "ok example", text: ex.code === 0 && ex.out === "ok example" ? "ok" : "ERROR", detail: ex.out };
				const v = await runClient(client, s.port, [...base, "--token", tokArg(v31), "--closed"]);
				const vOk = v.code === 0 && /^ok closed \d+$/.test(v.out);
				const vCell = { ok: vOk, text: vOk ? "closed" : "ERROR", detail: v.out };
				acceptRows.push({ profile: prof, server, client, cells: [exCell, vCell, await checkWarmToken(client, s, plain)] });
			}
		} finally {
			s.child.kill();
		}
		const details = readdirSync(auditDir)
			.filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f))
			.flatMap((f) => decodeSequence(readFileSync(join(auditDir, f))).map((x) => auditEntryFromValue(x)))
			.filter((e) => e?.kind === "token")
			.map((e) => e!.detail);
		v31Results.push({ profile: prof, server, details });
		rmSync(auditDir, { recursive: true, force: true });
	}
	// Default deadline (10 s): all three clients at once, without a token.
	for (const server of langs) {
		const s = await startServer(server, prof, 0, ["--root", toHex(adminRoot.rootId)]);
		try {
			const runs = await Promise.all(langs.map((client) => runClient(client, s.port, ["--remote", s.peerId, "--profile", prof, "--closed"])));
			const ms = runs.map((x) => Number(/^ok closed (\d+)$/.exec(x.out)?.[1] ?? NaN));
			const ok = runs.every((x) => x.code === 0) && ms.every((m) => m >= 9_000 && m <= 10_500);
			closedRows.push({ profile: prof, server, cell: { ok, text: ok ? "ok" : "ERROR", detail: runs.map((x, i) => `${langs[i]}: ${x.out}`).join("; ") } });
		} finally {
			s.child.kill();
		}
	}
}

// Node from node.json (PLANUNG 3b.0), in both profiles.
const configRows: Array<{ profile: Profile; server: Lang; cells: Cell[] }> = [];
/** Output per profile: all servers and clients of a profile must answer the same. */
const adminLines: Record<string, string[]> = {};
const writeLines: string[] = [];
const WRITE_PREFIX = "ok write roots=403 config.set=403 groups.set=0 groups=2 config=closed/1 tokens=0 rev=400";
const WRITE_EXACT = "ok write roots=1 config.set=0 groups.set=0 groups=2 config=closed/2 tokens=0 rev=400";
const LOCAL_PREFIX = "ok local roots=1/2/1 add=0 remove=0 echo=local describe=";
const LOCAL_SCHEMA = " schema=400 args[0].seed: unknown";
const localLines: Record<string, string[]> = {};
for (const prof of profiles) {
	const admin: string[] = (adminLines[prof] = []);
	const locals: string[] = (localLines[prof] = []);
	const adminRoot = createRoot(fromHex("07".repeat(32)), prof);
	const holder = createIdentity(fromHex(CLIENT_SEED), prof).peerId;
	const example = await issueToken(adminRoot, { holder, groups: ["admins"], rights: ["echo"], expires: new Date(Date.now() + 30 * 86_400_000) });
	const adminToken = await issueToken(adminRoot, { holder, prefixes: ["admin."], expires: new Date(Date.now() + 30 * 86_400_000) });
	const exactToken = await issueToken(adminRoot, { holder, rights: ["admin.roots.ls", "admin.config.set"], prefixes: ["admin."], expires: new Date(Date.now() + 30 * 86_400_000) });
	const otherRoot = toHex(createRoot(fromHex("08".repeat(32)), prof).rootId);
	for (const server of langs) {
		const dir = mkdtempSync(join(tmpdir(), `alligator-config-${server}-`));
		writeFileSync(join(dir, "node.seed"), SERVER_SEED + "\n");
		writeFileSync(join(dir, "access.datalog"), 'group_prefix("admins", "contacts.");\ngroup_right("admins", "lb.addrs");\n');
		// handshakeRate high: the clients come here in quick succession from 127.0.0.1, in
		// profile pq with several handshakes per run; the limit of 10/s (9.2) is meant for
		// protection, not for this test (otherwise it fails depending on the position of the second window).
		// Likewise keyFetchesPerIp: every pq client fetches the static key anew (10 per minute, Q9).
		const json = { v: 1, seed: "node.seed", appKey: "interop", profile: prof, roots: [rootIdText(adminRoot.rootId)], access: "access.datalog", limits: { admissionS: 1, handshakeRate: 1000, keyFetchesPerIp: 10_000 }, adminRemote: true };
		writeFileSync(join(dir, "node.json"), JSON.stringify(json, null, "\t"));
		// own address, so that another node with the same seed does not interfere
		const localAt = process.platform === "win32" ? `\\\\.\\pipe\\alligator-interop-${process.pid}-${prof}-${server}` : join(dir, "node.sock");
		const s = await startServer(server, prof, 0, ["--config", join(dir, "node.json"), "--local", localAt]);
		const writeAll = async (port: number, peerId: string, token: IssuedToken) => {
			const out: string[] = [];
			for (const client of langs) out.push((await runClient(client, port, ["--remote", peerId, "--profile", prof, "--token", tokArg(token), "--admin-write"])).out);
			return out;
		};
		let write: string[] = [];
		const cells: Cell[] = [];
		try {
			for (const client of langs) {
				const base = ["--remote", s.peerId, "--profile", prof];
				const ex = await runClient(client, s.port, [...base, "--token", tokArg(example), "--example"]);
				const closed = await runClient(client, s.port, [...base, "--closed"]);
				const ms = Number(/^ok closed (\d+)$/.exec(closed.out)?.[1] ?? NaN);
				const ok = ex.out === "ok example" && ms >= 900 && ms <= 1500;
				cells.push({ ok, text: ok ? `ok ${ms} ms` : "ERROR", detail: `${ex.out}; ${closed.out}` });
			}
			const lines: string[] = [];
			for (const client of langs) lines.push((await runClient(client, s.port, ["--remote", s.peerId, "--profile", prof, "--token", tokArg(adminToken), "--admin"])).out);
			admin.push(...lines);
			const same = lines.every((l) => l.startsWith("ok admin ") && l === admin[0]);
			cells.push({ ok: same, text: same ? "same" : "DIFFERENT", detail: lines.join(" | ") });
			write = [...(await writeAll(s.port, s.peerId, adminToken)), ...(await writeAll(s.port, s.peerId, exactToken))];
		} finally {
			await stopChild(s.child);
		}
		const tokens = readdirSync(join(dir, "tokens"));
		// example token, admin token and token with right("admin.roots.ls") etc.
		cells.push({ ok: tokens.length === 3, text: `${tokens.length} Token`, detail: tokens.join(",") });
		cells.push(checkAudit(join(dir, "audit"), langs.length));
		// Restart: changes from node.json and access.datalog stay in effect
		const s2 = await startServer(server, prof, 0, ["--config", join(dir, "node.json"), "--local", localAt]);
		const local: string[] = [];
		try {
			write.push((await runClient(server, s2.port, ["--remote", s2.peerId, "--profile", prof, "--token", tokArg(exactToken), "--admin-write"])).out);
			// Local transport (3b.3): without a token, add and remove a root
			for (const client of langs) local.push((await runClient(client, s2.port, ["--local", localAt, "--remote", s2.peerId, "--profile", prof, "--root", otherRoot])).out);
		} finally {
			await stopChild(s2.child);
		}
		const saved = JSON.parse(readFileSync(join(dir, "node.json"), "utf8"));
		const access = readFileSync(join(dir, "access.datalog"), "utf8");
		const n = langs.length;
		const writeOk =
			write.slice(0, n).every((l) => l === WRITE_PREFIX) &&
			write.slice(n).every((l) => l === WRITE_EXACT) &&
			saved.limits?.admissionS === 2 &&
			saved.adminRemote === true &&
			access.includes('group_right("ops", "echo");') &&
			access.includes('group_prefix("ops", "contacts.");');
		writeLines.push(...write);
		cells.push({ ok: writeOk, text: writeOk ? "ok" : "ERROR", detail: `${write.join(" | ")}; node.json limits ${JSON.stringify(saved.limits)}; access.datalog ${JSON.stringify(access)}` });
		const first = locals[0] ?? local[0] ?? "";
		const localOk = local.every((l) => l === first && l.startsWith(LOCAL_PREFIX) && l.endsWith(LOCAL_SCHEMA)) && saved.roots?.length === 1;
		locals.push(...local);
		cells.push({ ok: localOk, text: localOk ? "ok" : "ERROR", detail: `${local.join(" | ")}; node.json roots ${JSON.stringify(saved.roots)}` });
		configRows.push({ profile: prof, server, cells });
		rmSync(dir, { recursive: true, force: true });
	}
}

// Scope per root (PLANUNG BR1–BR9): a partner root restricted to prefixes and groups.
const SCOPE_LINE = "wide=ok noEcho=echo noGroup=contacts.put";
const scopeLines: string[] = [];
{
	const partner = createRoot(fromHex("0a".repeat(32)), "classic");
	const holder = createIdentity(fromHex(CLIENT_SEED), "classic").peerId;
	const example = await issueToken(partner, { holder, groups: ["admins"], rights: ["echo"], expires: new Date(Date.now() + 30 * 86_400_000) });
	const variants: Array<[string, { prefixes: string[]; groups: string[] }]> = [
		["wide", { prefixes: ["contacts.", "lb.", "echo"], groups: ["admins"] }],
		["noEcho", { prefixes: ["contacts.", "lb."], groups: ["admins"] }],
		["noGroup", { prefixes: ["contacts.", "lb.", "echo"], groups: [] }],
	];
	for (const server of langs) {
		const dir = mkdtempSync(join(tmpdir(), `alligator-scope-${server}-`));
		writeFileSync(join(dir, "node.seed"), SERVER_SEED + "\n");
		writeFileSync(join(dir, "access.datalog"), 'group_prefix("admins", "contacts.");\ngroup_right("admins", "lb.addrs");\n');
		const parts: string[][] = langs.map(() => []);
		try {
			for (const [name, scope] of variants) {
				const json = { v: 1, seed: "node.seed", appKey: "interop", profile: "classic", roots: [{ id: rootIdText(partner.rootId), scope }], access: "access.datalog", limits: { admissionS: 1, handshakeRate: 1000, keyFetchesPerIp: 10_000 } };
				writeFileSync(join(dir, "node.json"), JSON.stringify(json, null, "\t"));
				const s = await startServer(server, "classic", 0, ["--config", join(dir, "node.json")]);
				try {
					for (const [i, client] of langs.entries()) {
						const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", "classic", "--token", tokArg(example), "--example"]);
						// the first failing method, the same in all languages ("echo: …", "contacts.put: …")
						parts[i]!.push(`${name}=${r.out === "ok example" ? "ok" : (/^([a-z.]+)/.exec(r.out)?.[1] ?? r.out)}`);
					}
				} finally {
					await stopChild(s.child);
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		for (const [i, client] of langs.entries()) scopeLines.push(`${server}<-${client}: ${parts[i]!.join(" ")}`);
	}
}

/** Stops a server and waits until it is gone (files are written by then). */
function stopChild(child: ChildProcess): Promise<void> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) return resolve();
		child.once("exit", () => resolve());
		child.kill();
	});
}

/** Appends a block with arbitrary Datalog (without precheck, for tokens with v3.1). */
async function attenuateRaw(token: Uint8Array, rootId: Uint8Array, code: string): Promise<Uint8Array> {
	const b = await loadBiscuit();
	const t = b.Biscuit.fromBytes(token, b.PublicKey.fromBytes(rootIdEd25519(rootId), b.SignatureAlgorithm.Ed25519));
	const block = b.Biscuit.block_builder();
	block.addCode(code);
	return t.appendBlock(block).toBytes();
}

/**
 * Warm connection with a token: first directly (the server fetches the token with $token and
 * stores it), then through the proxy. Expects, as without a token, 4 messages each
 * (handshake, $manifest, echo, echo), echo warm 26/24 and at most 18 bytes more in the
 * handshake.
 */
async function checkWarmToken(client: Lang, s: Server, token: IssuedToken): Promise<Cell> {
	const args = ["--remote", s.peerId, "--profile", s.profile, "--token", tokArg(token), "--measure"];
	const cold = await runClient(client, s.port, args);
	if (cold.code !== 0 || cold.out !== "ok token") return { ok: false, text: "ERROR", detail: `cold: ${cold.out}` };
	const p = await startProxy(s);
	try {
		const r = await runClient(client, p.port, args);
		await sleep(50);
		// pq: first contact over two connections (fetch of the static key, then
		// setup), hence two handshake messages per direction and one more message.
		const pq = s.profile === "pq";
		const h = pq ? 2 : 1;
		const hs = p.c2s.slice(0, h).reduce((x, y) => x + y, 0) + p.s2c.slice(0, h).reduce((x, y) => x + y, 0);
		const more = hs - (pq ? PQ_HANDSHAKE : CLASSIC_HANDSHAKE);
		const n = p.c2s.length;
		const ok = r.code === 0 && r.out === "ok token" && n === 3 + h && p.s2c.length === n && more <= 18 && p.c2s[n - 1] === 26 && p.s2c[n - 1] === 24;
		return { ok, text: `${hs} (+${more}) ${p.c2s[n - 1]}/${p.s2c[n - 1]}`, detail: `${r.out}; out ${p.c2s.join(",")}; back ${p.s2c.join(",")}` };
	} finally {
		p.close();
	}
}

/**
 * Checks the audit log files of a server after the access part: per client one
 * `rejected admission` (first connection without a token) and one `forbidden callback` (403),
 * all entries readable, peer pseudonymous (16 bytes), IP only with `rejected`, one log key.
 */
function checkAudit(dir: string, clients: number): Cell {
	try {
		const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f));
		const entries = files.flatMap((f) => decodeSequence(readFileSync(join(dir, f))).map((v) => auditEntryFromValue(v)));
		if (entries.some((e) => !e)) return { ok: false, text: "ERROR", detail: "entry not readable" };
		const keys = decodeValue(readFileSync(join(dir, "keys")));
		if (!Array.isArray(keys) || keys.length !== 1) return { ok: false, text: "ERROR", detail: "keys" };
		const count = (kind: string, detail: string) => entries.filter((e) => e!.kind === kind && e!.detail === detail).length;
		const admission = count("rejected", "admission");
		const callback = count("forbidden", "callback");
		const pseudo = new Set(entries.map((e) => e!.peer && toHex(e!.peer)));
		const ipOk = entries.every((e) => (e!.kind === "rejected" ? e!.ip === "127.0.0.1" : e!.ip === null));
		const ok = admission === clients && callback === clients && ipOk && pseudo.size === 1 && entries.every((e) => e!.peer?.length === 16);
		const detail = `${entries.length} entries: ${admission}× rejected admission, ${callback}× forbidden callback${ipOk ? "" : ", IP wrong"}`;
		return { ok, text: ok ? "ok" : "ERROR", detail };
	} catch (e) {
		return { ok: false, text: "ERROR", detail: String(e) };
	}
}

const widths = [9, 8, 8, ...checks.map((c) => Math.max(c.length, 16) + 2)];
const line = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join("");
console.log("\n" + line(["Profile", "Server", "Client", ...checks]));
for (const r of rows) console.log(line([r.profile, r.server, r.client, ...r.cells.map((c) => (c.ok ? c.text : `${c.text} ✗`))]));
console.log('\nBytes: handshake without tokens, then echo("hi") warm out/back. classic: expected 222 26/24 and 498 82/82.');
console.log("pq: first contact (fetch and setup) + second setup; expected 9632+4720 26/24 and 10180+4994 82/82.");
console.log(`Stream bytes: 100 × "hi" server → client, difference to 0 items; at most ${MAX_STREAM_MESSAGES} messages.`);
console.log("\nRaw frames (client TypeScript): credit violation → 400, cancel → exactly one ERROR 499, the same ID clean afterwards.");
for (const r of raw) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}${r.cell.ok ? "ok" : "ERROR ✗"}  ${r.cell.detail}`);
console.log("\nLoad (S1, default limits, profile classic): 10 handshakes/s per IP, 16 connections per IP.");
for (const r of raw) if (r.load) console.log(`${r.server.padEnd(8)}${r.load.ok ? "ok" : "ERROR ✗"}  ${r.load.detail}`);
console.log("\nAccess (token from the admin, closed mode; pq with seal): closed without token, echo allowed, callback 403, $present.");
for (const r of accessRows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}← ${r.client.padEnd(6)}${r.cell.ok ? "ok" : `ERROR ✗  ${r.cell.detail}`}`);
const accessFailed = accessRows.filter((r) => !r.cell.ok);
console.log("\nAudit log (files from the access part, read with TypeScript):");
for (const r of auditRows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}${r.cell.ok ? "ok" : "ERROR ✗"}  ${r.cell.detail}`);
const auditFailed = auditRows.filter((r) => !r.cell.ok);
console.log("\nRevocation (server polls every 300 ms; pq with Ed25519 and ML-DSA-65): echo allowed, entry at the client, echo 403.");
for (const r of revokeRows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}← ${r.client.padEnd(6)}${r.cell.ok ? "ok" : `ERROR ✗  ${r.cell.detail}`}`);
const revokeFailed = revokeRows.filter((r) => !r.cell.ok);
const failed = rows.filter((r) => r.cells.some((c) => !c.ok));
const rawFailed = raw.filter((r) => !r.cell.ok || (r.load && !r.load.ok));
for (const r of failed) {
	r.cells.forEach((c, i) => {
		if (!c.ok) console.error(`${r.profile}: ${r.client} → ${r.server}, ${checks[i]}: ${c.detail}`);
	});
}
console.log(failed.length === 0 ? `\nall ${rows.length} combinations passed (${checks.length} checks each)` : `\n${failed.length} combination(s) failed`);
console.log(rawFailed.length === 0 ? `all ${raw.length} servers pass the raw-frame checks` : `${rawFailed.length} server(s) failed the raw-frame checks`);
console.log(accessFailed.length === 0 ? `all ${accessRows.length} combinations pass the access check` : `${accessFailed.length} combination(s) failed the access check`);
console.log(revokeFailed.length === 0 ? `all ${revokeRows.length} combinations pass the revocation check` : `${revokeFailed.length} combination(s) failed the revocation check`);
console.log(auditFailed.length === 0 ? `all ${auditRows.length} servers write a valid audit log` : `${auditFailed.length} server(s) with a faulty audit log`);

console.log("\nPhase 3 acceptance (both profiles): example 8.9, token with != (v3.1), warm connection with token (handshake, echo out/back):");
const acceptChecks = ["8.9", "v3.1", "warm with token"];
const aw = [9, 8, 8, 10, 10, 22];
const aline = (cols: string[]) => cols.map((c, i) => c.padEnd(aw[i]!)).join("");
console.log(aline(["Profile", "Server", "Client", ...acceptChecks]));
for (const r of acceptRows) console.log(aline([r.profile, r.server, r.client, ...r.cells.map((c) => (c.ok ? c.text : `${c.text} ✗`))]));
for (const r of acceptRows) for (const [i, c] of r.cells.entries()) if (!c.ok) console.log(`${r.profile}: ${r.server} ← ${r.client}, ${acceptChecks[i]}: ${c.detail}`);
const v31Details = new Set(v31Results.flatMap((r) => r.details));
const v31Ok = v31Results.length === 0 || (v31Results.every((r) => r.details.length === langs.length) && v31Details.size === 1);
console.log(`v3.1 in the audit log: ${v31Results.map((r) => `${r.profile} ${r.server} ${r.details.length}× ${[...new Set(r.details)].join(",")}`).join("; ")}${v31Ok ? "" : " ✗"}`);
console.log("Default deadline without token (≤ 10 s, no manifest):");
for (const r of closedRows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}${r.cell.ok ? "ok" : "ERROR ✗"}  ${r.cell.detail}`);
const acceptFailed = acceptRows.filter((r) => r.cells.some((c) => !c.ok)).length + closedRows.filter((r) => !r.cell.ok).length + (v31Ok ? 0 : 1);
console.log(acceptFailed === 0 ? "Phase 3 acceptance passed" : `Phase 3 acceptance: ${acceptFailed} errors`);

console.log("\nNode from node.json (3b.0, both profiles): per client example 8.9 and deadline 1 s without token; then tokens/ and audit/:");
const cw = [9, 8, 14, 14, 14, 12, 10, 8, 11, 8];
console.log(["Profile", "Server", ...langs, "admin.*", "tokens/", "audit/", "write", "local"].map((c, i) => c.padEnd(cw[i]!)).join(""));
for (const r of configRows) console.log([r.profile, r.server, ...r.cells.map((c) => (c.ok ? c.text : `${c.text} ✗`))].map((c, i) => c.padEnd(cw[i]!)).join(""));
for (const r of configRows) for (const c of r.cells) if (!c.ok) console.log(`${r.profile} ${r.server}: ${c.detail}`);
for (const [prof, l] of Object.entries(adminLines)) if (l[0]) console.log(`Admin API ${prof} (all servers, all clients): ${l[0]}`);
if (writeLines[0]) console.log(`Admin API write (3b.2, adminRemote): prefix token "${WRITE_PREFIX}", token with right(…) "${WRITE_EXACT}", the same after restart`);
for (const [prof, l] of Object.entries(localLines)) if (l[0]) console.log(`Local transport ${prof} (3b.3, without token) and schemas (3b.4): "${l[0]}" in all languages`);
const configFailed = configRows.filter((r) => r.cells.some((c) => !c.ok)).length;
console.log(configFailed === 0 ? `all ${configRows.length} servers start correctly from node.json` : `${configFailed} server(s) with errors from node.json`);
const scopeFailed = scopeLines.filter((l) => !l.endsWith(": " + SCOPE_LINE)).length;
for (const l of scopeLines) if (!l.endsWith(": " + SCOPE_LINE)) console.log(`scope ${l}`);
console.log(scopeFailed === 0 ? `Scope per root (BR1–BR9): "${SCOPE_LINE}" in all ${scopeLines.length} combinations` : `${scopeFailed} combination(s) failed the scope check`);
// Finding addresses (PLANUNG 4.5): C registers with B (--join) and publishes its
// bound address (loopback, only in the test). A asks B for C: B fetches C's own record
// over C's connection (one hop). With --dial-loopback A dials the address and calls
// echo; without it the address is dropped as loopback (SPEC 2), then with --connect as a multiaddr. Per profile
// all 9 pairs B, C; A rotates.
type LookupRow = { profile: Profile; b: Lang; c: Lang; a: Lang; cell: Cell };
const lookupRows: LookupRow[] = [];
for (const prof of profiles) {
	for (const [i, b] of langs.entries()) {
		for (const [j, c] of langs.entries()) {
			const a = langs[(i + j) % 3]!;
			const sb = await startServer(b, prof, 0);
			let sc: Server | undefined;
			try {
				sc = await startServer(c, prof, 0, ["--announce-self", "--join", `127.0.0.1:${sb.port}`, "--join-remote", sb.peerId], "03".repeat(32));
				const base = ["--remote", sb.peerId, "--profile", prof, "--find", sc.peerId];
				const yes = await runClient(a, sb.port, [...base, "--dial-loopback"]);
				// without --dial-loopback, and --connect as a multiaddr (SPEC 2)
				const no = await runClient(a, sb.port, base, 30_000, `/ip4/127.0.0.1/tcp/${sb.port}`);
				const ok = yes.code === 0 && yes.out === "ok find addrs=1 dialable=1" && no.code === 0 && no.out === "ok find addrs=1 dialable=0";
				lookupRows.push({ profile: prof, b, c, a, cell: { ok, text: ok ? "ok" : "ERROR", detail: `${yes.out} | ${no.out}` } });
			} catch (e) {
				lookupRows.push({ profile: prof, b, c, a, cell: { ok: false, text: "ERROR", detail: (e as Error).message } });
			} finally {
				if (sc) await stopChild(sc.child);
				await stopChild(sb.child);
			}
		}
	}
}
// mDNS (PLANUNG 4.6): on Windows only via unicast on loopback (no multicast, no
// firewall prompt); interop/k8s-mdns.ts checks multicast in Kubernetes. Per server
// once with a wrong appKey: no reply.
type MdnsRow = { profile: Profile; server: Lang; client: Lang; cell: Cell };
const mdnsRows: MdnsRow[] = [];
for (const prof of profiles) {
	for (const server of langs) {
		const s = await startServer(server, prof, 0, ["--mdns", "127.0.0.1:0"]);
		try {
			const at = `127.0.0.1:${s.mdnsPort}`;
			for (const client of langs) {
				const r = await runClient(client, s.port, ["--profile", prof, "--mdns-find", s.peerId, "--mdns-at", at]);
				const ok = r.code === 0 && r.out === "ok mdns addrs=1";
				mdnsRows.push({ profile: prof, server, client, cell: { ok, text: ok ? "ok" : "ERROR", detail: r.out } });
			}
			const wrong = await runClient(server, s.port, ["--profile", prof, "--app-key", "anders", "--mdns-find", s.peerId, "--mdns-at", at]);
			const ok = wrong.code === 0 && wrong.out === "ok mdns addrs=0";
			mdnsRows.push({ profile: prof, server, client: server, cell: { ok, text: ok ? "ok" : "ERROR", detail: `wrong appKey: ${wrong.out}` } });
		} finally {
			await stopChild(s.child);
		}
	}
}

// pkarr (PLANUNG 4.7): a test relay in this process on 127.0.0.1 (no public
// relays, no DHT). Every server publishes, every client finds it and calls
// echo; per server once without --dial-loopback (loopback is discarded) and once with
// a wrong appKey (cannot be decrypted).
type PkarrRow = { profile: Profile; server: Lang; client: Lang; cell: Cell };
const pkarrRows: PkarrRow[] = [];
const relay = await servePkarrRelay({ host: "127.0.0.1", port: 0 });
const relayUrl = `http://127.0.0.1:${relay.port}`;
for (const prof of profiles) {
	for (const server of langs) {
		const s = await startServer(server, prof, 0, ["--announce-self", "--pkarr", relayUrl]);
		try {
			const base = ["--profile", prof, "--pkarr-find", s.peerId, "--pkarr-relay", relayUrl];
			for (const client of langs) {
				const r = await runClient(client, s.port, [...base, "--dial-loopback"]);
				const ok = r.code === 0 && r.out === "ok pkarr addrs=1 dialable=1";
				pkarrRows.push({ profile: prof, server, client, cell: { ok, text: ok ? "ok" : "ERROR", detail: r.out } });
			}
			const no = await runClient(server, s.port, base);
			const wrong = await runClient(server, s.port, [...base, "--dial-loopback", "--app-key", "anders"]);
			const ok = no.code === 0 && no.out === "ok pkarr addrs=1 dialable=0" && wrong.code === 0 && wrong.out === "ok pkarr none";
			pkarrRows.push({ profile: prof, server, client: server, cell: { ok, text: ok ? "ok" : "ERROR", detail: `without loopback / wrong appKey: ${no.out} | ${wrong.out}` } });
		} catch (e) {
			pkarrRows.push({ profile: prof, server, client: server, cell: { ok: false, text: "ERROR", detail: (e as Error).message } });
		} finally {
			await stopChild(s.child);
		}
	}
}
await relay.close();

console.log("\nFinding addresses (step 4.5, $lookup via B, one hop): profile, B, C, A:");
for (const r of lookupRows) console.log(`${r.profile.padEnd(9)}${r.b.padEnd(6)}${r.c.padEnd(6)}${r.a.padEnd(6)}${r.cell.ok ? "ok" : `ERROR ✗  ${r.cell.detail}`}`);
const lookupFailed = lookupRows.filter((r) => !r.cell.ok).length;
console.log(lookupFailed === 0 ? `$lookup: all ${lookupRows.length} combinations passed` : `$lookup: ${lookupFailed} errors`);
console.log("\nmDNS (step 4.6, unicast on loopback): profile, server, client:");
for (const r of mdnsRows) if (!r.cell.ok) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(6)}${r.client.padEnd(6)}ERROR ✗  ${r.cell.detail}`);
const mdnsFailed = mdnsRows.filter((r) => !r.cell.ok).length;
const mdnsPairs = mdnsRows.length - profiles.length * langs.length;
console.log("\npkarr (step 4.7, test relay on loopback): profile, server, client:");
for (const r of pkarrRows) if (!r.cell.ok) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(6)}${r.client.padEnd(6)}ERROR ✗  ${r.cell.detail}`);
const pkarrFailed = pkarrRows.filter((r) => !r.cell.ok).length;
const pkarrPairs = pkarrRows.length - profiles.length * langs.length;
console.log(pkarrFailed === 0 ? `pkarr: all ${pkarrRows.length} checks passed (${pkarrPairs} combinations, ${pkarrRows.length - pkarrPairs} without loopback and with wrong appKey)` : `pkarr: ${pkarrFailed} errors`);
console.log(mdnsFailed === 0 ? `mDNS: all ${mdnsRows.length} checks passed (${mdnsPairs} combinations, ${mdnsRows.length - mdnsPairs} with wrong appKey)` : `mDNS: ${mdnsFailed} errors`);
// alligator node … and Phase 3b acceptance (interop/admin.ts, peers and binary built above)
console.log("");
const adminRun = spawnSync(process.execPath, [root + "interop/admin.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const adminFailed = adminRun.status !== 0;
// Load balancing across languages (interop/balance.ts, PLANUNG 4e.4)
console.log("");
const balanceRun = spawnSync(process.execPath, [root + "interop/balance.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const balanceFailed = balanceRun.status !== 0;
// Redeeming invitations across languages (interop/invite.ts, PLANUNG 4c.4)
console.log("");
const inviteRun = spawnSync(process.execPath, [root + "interop/invite.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const inviteFailed = inviteRun.status !== 0;

// Own devices across languages (interop/devices.ts, PLANUNG 4c.6b)
const devicesRun = spawnSync(process.execPath, [root + "interop/devices.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const devicesFailed = devicesRun.status !== 0;

// The network key that renews itself, across languages (interop/keys.ts, PLANUNG GS.5)
console.log("");
const keysRun = spawnSync(process.execPath, [root + "interop/keys.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const keysFailed = keysRun.status !== 0;

// WebSocket across languages (interop/websocket.ts, PLANUNG WS.6)
console.log("");
const wsRun = spawnSync(process.execPath, [root + "interop/websocket.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const wsFailed = wsRun.status !== 0;

// QUIC between Go and Rust (interop/quic.ts, PLANUNG QU4.3)
console.log("");
const quicRun = spawnSync(process.execPath, [root + "interop/quic.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const quicFailed = quicRun.status !== 0;

// Nodes over QUIC, and those without it (interop/quic-nodes.ts, PLANUNG QU4.5)
console.log("");
const quicNodesRun = spawnSync(process.execPath, [root + "interop/quic-nodes.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const quicNodesFailed = quicNodesRun.status !== 0;

// UDP service of the own DHT across languages (interop/dht.ts, PLANUNG 4d.3)
console.log("");
const dhtRun = spawnSync(process.execPath, [root + "interop/dht.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const dhtFailed = dhtRun.status !== 0;

// Mandates for partners across languages (interop/partner.ts, SPEC 8.13)
console.log("");
const partnerRun = spawnSync(process.execPath, [root + "interop/partner.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const partnerFailed = partnerRun.status !== 0;

// App key from a file across languages (interop/app-key.ts, PLANUNG AK.1)
console.log("");
const appKeyRun = spawnSync(process.execPath, [root + "interop/app-key.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const appKeyFailed = appKeyRun.status !== 0;

// Languages of $describe across languages (interop/describe.ts, PLANUNG MB.2)
console.log("");
const describeRun = spawnSync(process.execPath, [root + "interop/describe.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const describeFailed = describeRun.status !== 0;

// Port forwarding across languages (interop/forward.ts, PLANUNG PW)
console.log("");
const forwardRun = spawnSync(process.execPath, [root + "interop/forward.ts", "--no-build"], { cwd: root, stdio: "inherit" });
const forwardFailed = forwardRun.status !== 0;

process.exit(!adminFailed && !balanceFailed && scopeFailed === 0 && !inviteFailed && !wsFailed && !quicFailed && !quicNodesFailed && !devicesFailed && !keysFailed && !dhtFailed && !appKeyFailed && !partnerFailed && !describeFailed && !forwardFailed && failed.length === 0 && rawFailed.length === 0 && accessFailed.length === 0 && revokeFailed.length === 0 && auditFailed.length === 0 && acceptFailed === 0 && configFailed === 0 && lookupFailed === 0 && mdnsFailed === 0 && pkarrFailed === 0 ? 0 : 1);
