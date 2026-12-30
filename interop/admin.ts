/**
 * The command `alligator` (Rust, `rust/src/bin/alligator/`) against fresh nodes in all three
 * languages (PLANUNG 3b.5 and acceptance 5b.2). Every command call goes to the binary
 * `target/debug/alligator` (working directory a temp dir, passphrase from
 * `ALLIGATOR_PASSPHRASE`, `--lang de`); the raw protocol checks stay in TypeScript.
 *
 * - `alligator node …` per language (TS, Go, Rust): a fresh root, admin identity and admin
 *   token, a node from `node init`, then locally (without token) and over the network (token
 *   `right_prefix("admin.")`): status, roots, groups, config, call, methods, tokens,
 *   revocations, peers, log, privacy export/delete, multiaddrs as `--addr`, clear errors.
 *   The lines that depend only on the state must be the same in all three languages.
 * - Phase 3b acceptance: a fresh root and three fresh nodes set up only with the command.
 *   1. Token, call allowed, revoke, then 403. 2. `admin.roots.*` and `admin.config.set` not
 *   reachable over the network, not even with `right_prefix("admin.")`. 3. Every `admin.*`
 *   method gives the same CBOR in all languages and 400 for invalid arguments.
 *
 *   node interop/admin.ts               (builds the peers and the binary first)
 *   node interop/admin.ts --no-build    (from interop/run.ts, which built them)
 *
 * Nodes listen only on 127.0.0.1 (node.json from `node init` with `/ip4/127.0.0.1/tcp/0`
 * and `"mdns": false`, peers with `--listen 127.0.0.1:0`).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
	ADMIN_DESCRIBE,
	call,
	closeRpc,
	connectHello,
	createRoot,
	createService,
	describe,
	encodeValue,
	isCallError,
	LOCAL_PIPE_PREFIX,
	parsePeerIdText,
	parseRootIdText,
	type RpcConn,
	serveRpc,
	source,
	toHex,
	type Value,
} from "../js/src/main.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const ALLIGATOR = join(root, `target/debug/alligator${exe}`);
const PASSPHRASE = "richtig-lange-passphrase";

type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];
const PEERS: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [join(root, "js/src/bin/peer.ts")]],
	go: [join(root, `go/bin/peer${exe}`), []],
	rust: [join(root, `target/debug/peer${exe}`), []],
};

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/peer${exe}`, "./cmd/peer"], "go"],
		["go", ["build", "-o", `bin/alligator-node${exe}`, "./cmd/alligator-node"], "go"],
		["cargo", ["build", "--quiet", "--bins"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

// ---------------------------------------------------------------------------------------------
// The command and the peers

type Result = { code: number | null; out: string; err: string };

/** Runs `alligator <argv> --lang de` in `cwd`. Output without the final line break. */
function alligator(cwd: string, argv: string[], timeoutMs = 60_000): Promise<Result> {
	return new Promise((resolve, reject) => {
		const child = spawn(ALLIGATOR, [...argv, "--lang", "de"], {
			cwd,
			env: { ...process.env, ALLIGATOR_PASSPHRASE: PASSPHRASE, MSYS_NO_PATHCONV: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (b: Buffer) => out.push(b));
		child.stderr.on("data", (b: Buffer) => err.push(b));
		const timer = setTimeout(() => child.kill(), timeoutMs);
		child.once("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			const text = (b: Buffer[]) => Buffer.concat(b).toString("utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "");
			resolve({ code, out: text(out), err: text(err) });
		});
	});
}

/** `cmd` and `ok` for one working directory (like `makeIo` in the old admin tests). */
function commands(cwd: string) {
	const cmd = (...argv: string[]) => alligator(cwd, argv);
	const ok = async (...argv: string[]): Promise<string> => {
		const r = await cmd(...argv);
		assert.equal(r.code, 0, `alligator ${argv.join(" ")}: ${r.err}`);
		return r.out;
	};
	return { cmd, ok };
}

/** `alligator node init` on loopback; then `"mdns": false` in node.json. */
async function nodeInit(ok: (...a: string[]) => Promise<string>, cwd: string, appKey: string, dir: string): Promise<void> {
	await ok("node", "init", "--app-key", appKey, "--profile", "classic", "--listen", "/ip4/127.0.0.1/tcp/0", "--root", "root.root.id", "--dir", dir);
	const file = join(cwd, dir, "node.json");
	const json = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual(json.listen, ["/ip4/127.0.0.1/tcp/0"]);
	json.mdns = false;
	json.limits = { admissionS: 10, datalogTimeMs: 1000 };
	writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
}

const running = new Set<ChildProcess>();
// the peers go away also on failure (and on exceptions outside of finally)
process.on("exit", () => {
	for (const c of running) c.kill();
});

type Node = { child: ChildProcess; addr: string; peer: string };

async function startNode(lang: Lang, config: string, local: string): Promise<Node> {
	const [bin, base] = PEERS[lang];
	const child = spawn(bin, [...base, "--config", config, "--local", local, "--listen", "127.0.0.1:0", "--tokens", "0", "--level", "0"], { stdio: ["ignore", "pipe", "inherit"] });
	running.add(child);
	child.once("exit", () => running.delete(child));
	const line = await new Promise<string>((res, rej) => {
		createInterface({ input: child.stdout! }).once("line", res);
		child.once("exit", () => rej(new Error(`${lang} node exited`)));
		child.once("error", rej);
	});
	const [, addr, peer] = line.split(" ");
	return { child, addr: addr!, peer: peer! };
}

function stopNode(child: ChildProcess): Promise<void> {
	return new Promise((r) => {
		if (child.exitCode !== null || child.signalCode !== null) return r();
		child.once("exit", () => r());
		child.kill();
	});
}

const localPath = (dir: string, nodeDir: string, name: string) =>
	process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}${name}-${randomBytes(6).toString("hex")}` : join(dir, nodeDir, "node.sock");

// ---------------------------------------------------------------------------------------------
// Part 1: alligator node … against the node in each language

/** Lines that must be the same in all languages. */
const same: Partial<Record<Lang, string[]>> = {};
// root ID and token ref are new in every run
const mask = (l: string) => l.replace(/\bb5[a-z2-7]{40,}/g, "<root>").replace(/\b[0-9a-f]{32}\b/g, "<ref>");

async function nodeChecks(lang: Lang): Promise<number> {
	let checks = 0;
	const check = () => checks++;
	const dir = mkdtempSync(join(tmpdir(), `alligator-admin-node-${lang}-`));
	const { cmd, ok } = commands(dir);
	let n: Node | undefined;
	try {
		// Root, own identity and admin token (right_prefix("admin."))
		const rootId = await ok("root", "init", "--classic");
		const me = await ok("node", "whoami", "--profile", "classic");
		await ok("token", "issue", me, "--prefix", "admin.", "--expires", "1d", "--out", "admin.token");
		// fresh node with this root (closed, adminRemote false)
		await nodeInit(ok, dir, "test", "node");
		const local = localPath(dir, "node", "admin-test");
		n = await startNode(lang, join(dir, "node", "node.json"), local);
		const lines: string[] = [];

		// local: everything without a token
		const status = await ok("node", "connect", "--node", "node/node.json", "--local", local);
		assert.match(status, /profile\s+classic/);
		assert.match(status, new RegExp(`peer-id\\s+${n.peer}`));
		assert.deepEqual(JSON.parse(readFileSync(join(dir, "admin.target.json"), "utf8")).kind, "local");
		check();
		assert.equal(await ok("node", "roots", "ls"), rootId);
		check();
		await ok("node", "groups", "set", "ops", "--right", "echo", "--prefix", "contacts.");
		lines.push(await ok("node", "groups", "ls"));
		await ok("node", "config", "set", "limits.admissionS=3", "mode=closed");
		const cfg = await ok("node", "config", "get");
		assert.match(cfg, /limits\s+\{.*"admissionS":3/);
		check();
		lines.push(cfg.split("\n").filter((l) => !l.startsWith("seed")).join("\n"));
		lines.push(await ok("node", "call", "echo", "hi"));
		const methods = await ok("node", "methods");
		// the texts of built-in methods come from the command, those of own ones from the node (MB1, MB3)
		assert.match(methods, /^admin\.status\s+call\s+Zustand des Knotens$/m);
		assert.match(methods, /^admin\.log\s+source\b/m);
		assert.match(methods, /^echo\s+call\s+gibt das Argument zurück$/m);
		check();
		const schemas = await ok("node", "methods", "--schema");
		// the Rust binary prints the keys of JSON objects sorted ("elems" before "t")
		assert.match(schemas, /^admin\.config\.set\s+call\b.*\n    args\s+\{"t":"tuple"/m);
		check();
		lines.push(await ok("node", "call", "echo", '{"a":[1,"hex:ff"]}'));
		// arguments (formerly parseValue/configArgs in admin/src/node.ts): hex:, JSON, plain text
		assert.equal(await ok("node", "call", "echo", "hex:0a0b"), '"hex:0a0b"');
		assert.equal(await ok("node", "call", "echo", '"hi"'), '"hi"');
		assert.equal(await ok("node", "call", "echo", "5"), "5");
		const badHex = await cmd("node", "call", "echo", "hex:zz");
		assert.equal(badHex.code, 1);
		lines.push(badHex.err);
		check();
		const empty = await cmd("node", "config", "set", "=1");
		assert.equal(empty.code, 1);
		lines.push(empty.err);
		check();
		const bad = await cmd("node", "config", "set", "seed=x");
		assert.equal(bad.code, 1);
		lines.push(bad.err);
		check();
		// token for the node as holder, store it; revoke a second one
		await ok("token", "issue", n.peer, "--right", "echo", "--expires", "1d", "--out", "node.token");
		const ref = await ok("node", "tokens", "put", "node.token");
		assert.equal(await ok("node", "tokens", "ls"), ref);
		check();
		await ok("token", "issue", n.peer, "--right", "lb.addrs", "--expires", "1d", "--out", "gone.token");
		await ok("token", "revoke", "gone.token", "--out", "gone.rev");
		await ok("node", "revocations", "put", "gone.rev");
		check();

		// over the network with token right_prefix("admin.")
		const net = ["--peer", n.peer, "--addr", n.addr, "--token", "admin.token", "--app-key", "test", "--profile", "classic"];
		await ok("node", "connect", ...net);
		assert.deepEqual(JSON.parse(readFileSync(join(dir, "admin.target.json"), "utf8")).kind, "network");
		check();
		const peers = await ok("node", "peers");
		// local with the same identity as over the network (admin.seed)
		const localPeers = await ok("node", "peers", "--node", "node/node.json", "--local", local);
		assert.match(localPeers, new RegExp(`^${me} in local `, "m"));
		// since as a date since BA4 (SPEC 0.104), e.g. seit=2026-12-23T01:24:38.055Z
		assert.match(peers, new RegExp(`${me} in 127\\.0\\.0\\.1:\\d+ seit=\\d{4}-\\d\\d-\\d\\dT\\S+Z offen=1`));
		check();
		await ok("node", "log", "--since", "1h");
		check();
		const takeover = await cmd("node", "roots", "add", rootId);
		assert.equal(takeover.code, 1);
		lines.push(takeover.err); // takeover protection: over the network 403
		check();
		lines.push(await ok("node", "groups", "ls"));
		lines.push(await ok("node", "tokens", "ls"));
		// export and deletion for the own peer ID (13.4): the admin's token, log, connection
		const ex = JSON.parse(await ok("node", "privacy", "export", me));
		assert.equal(ex["peer-id"], me);
		assert.ok(ex.log.some((e: unknown[]) => e[1] === "forbidden" && e[4] === "admin.roots.add"));
		check();
		lines.push(`export tokens=${ex.tokens.length} connections=${ex.connections.length} keys=${ex.keys.length}`);
		const del = JSON.parse(await ok("node", "privacy", "delete", me));
		assert.equal(del.retained.log >= ex.log.length, true);
		check();
		lines.push(`delete ${JSON.stringify(del.deleted)} revocations=${del.retained.revocations} connections=${del.retained.connections}`);
		// Deletion is not a revocation: whoever has the token presents it again on the next
		// connection, and the node stores it anew.
		await ok("node", "status");
		lines.push(`after tokens=${JSON.parse(await ok("node", "privacy", "export", me)).tokens.length}`);
		// --addr also as multiaddrs (SPEC 2): a wrong one first, then the right one
		const port = n.addr.slice(n.addr.lastIndexOf(":") + 1);
		const ma = ["--peer", n.peer, "--addr", `/ip4/127.0.0.1/tcp/1,/ip4/127.0.0.1/tcp/${port}`, "--token", "admin.token", "--app-key", "test", "--profile", "classic"];
		assert.match(await ok("node", "status", ...ma), /./);
		check();
		const badMa = await cmd("node", "status", ...ma.slice(0, 3), "/ip4/127.0.0.1/tcpx/1", ...ma.slice(4));
		assert.equal(badMa.code, 1);
		assert.match(badMa.err, /Multiaddr|multiaddr|tcpx/);
		check();
		// without token file or wrong node: clear errors
		const wrong = await cmd("node", "status", "--peer", me, "--addr", n.addr, "--token", "admin.token", "--app-key", "test", "--profile", "classic");
		assert.equal(wrong.code, 1);
		assert.match(wrong.err, /^Fehler: Verbindung zu .* gescheitert/);
		check();
		const noToken = await cmd("node", "status", "--peer", n.peer, "--addr", n.addr, "--app-key", "test", "--profile", "classic");
		assert.equal(noToken.code, 1);
		assert.match(noToken.err, /^Fehler: /);
		lines.push(noToken.err);
		check();

		same[lang] = lines;
		if (process.env.ADMIN_ZEILEN) console.log(lines.join("\n")); // to look at the compared lines
		const firstLang = langs.find((l) => same[l])!;
		assert.deepEqual(lines.map(mask), same[firstLang]!.map(mask), `${lang} differs from ${firstLang}`);
		check();
		return checks;
	} finally {
		if (n) await stopNode(n.child);
		rmSync(dir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------------------------
// Part 2: Phase 3b acceptance (PLANUNG 5b.2)

const CLIENT = createService([]);
const SEED = new Uint8Array(32).fill(9); // fixed seed of the raw client: same peer ID everywhere

/** Result of a call as text: `ok <CBOR hex>` or `<code> <message>`. */
async function outcome(c: RpcConn, m: string, args: Value[], maskValue?: (v: Value) => Value): Promise<string> {
	const kind = ADMIN_DESCRIBE[m]?.item === undefined ? 0 : 2;
	try {
		let v: Value;
		if (kind === 2) {
			const s = source(c, m, args);
			const items: Value[] = [];
			for await (const x of s) items.push(x);
			v = [items, await s.result];
		} else v = await call(c, m, args);
		return `ok ${toHex(encodeValue(maskValue ? maskValue(v) : v))}`;
	} catch (e) {
		if (isCallError(e)) return `${e.callCode} ${e.callMessage ?? ""}`.trim();
		throw e;
	}
}

/** Fields that necessarily differ between nodes (time, own peer ID, log key). */
function maskStatus(v: Value): Value {
	const { "peer-id": _p, "uptime-s": _l, ...rest } = v as { [k: string]: Value };
	return rest;
}
function maskPeers(v: Value): Value {
	const [items, n] = v as [Value[], Value];
	return [items.map((x) => {
		const p = x as { [k: string]: Value };
		// the call itself; the node's own question for revocations may still be open beside it (CI37)
		return { ...p, since: 0, "open-calls": Number(p["open-calls"]) >= 1 };
	}), n];
}
function maskLog(v: Value): Value {
	const [items, n] = v as [Value[][], Value];
	return [items.map(([, kind, peer, ip, detail]) => [0, kind!, peer === null ? null : "pseudonym", ip!, detail!]), n];
}

/** What `alligator node call` prints for a refused call (German texts, as in the checks above). */
const FORBIDDEN = "Fehler: echo: 403 – nicht erlaubt: keines deiner Tokens gewährt diese Methode";

async function acceptance(): Promise<{ checks: number; lines: number }> {
	let checks = 0;
	const dir = mkdtempSync(join(tmpdir(), "alligator-acceptance-3b-"));
	const { cmd, ok } = commands(dir);
	const nodes: Array<Node & { lang: Lang; local: string }> = [];
	try {
		// Fresh root, admin identity, admin token; three fresh nodes
		const rootId = await ok("root", "init", "--classic");
		const me = await ok("node", "whoami", "--profile", "classic");
		await ok("token", "issue", me, "--prefix", "admin.", "--expires", "1d", "--out", "admin.token");
		for (const lang of langs) {
			await nodeInit(ok, dir, "acceptance", `node-${lang}`);
			const local = localPath(dir, `node-${lang}`, `acceptance-${lang}`);
			nodes.push({ lang, ...(await startNode(lang, join(dir, `node-${lang}`, "node.json"), local)), local });
		}
		const net = (n: (typeof nodes)[number], ...tokens: string[]) => ["--peer", n.peer, "--addr", n.addr, ...tokens.flatMap((f) => ["--token", f]), "--app-key", "acceptance", "--profile", "classic"];
		const localArgs = (n: (typeof nodes)[number]) => ["--node", `node-${n.lang}/node.json`, "--local", n.local];

		// 1. Issue a token, call allowed, revoke, then 403
		for (const n of nodes) {
			const r = await cmd("node", "call", "echo", "hi", ...net(n, "admin.token"));
			// 403 with its explanation since BA3 (SPEC 0.104)
			assert.equal(r.err, FORBIDDEN, `${n.lang}: without right`);
			checks++;
		}
		await ok("token", "issue", me, "--right", "echo", "--expires", "1d", "--out", "echo.token");
		for (const n of nodes) {
			assert.equal(await ok("node", "call", "echo", "hi", ...net(n, "admin.token", "echo.token")), '"hi"', `${n.lang}: allowed`);
			checks++;
		}
		const revocationId = await ok("token", "revoke", "echo.token", "--out", "echo.rev");
		for (const n of nodes) await ok("node", "revocations", "put", "echo.rev", ...localArgs(n));
		for (const n of nodes) {
			const r = await cmd("node", "call", "echo", "hi", ...net(n, "admin.token", "echo.token"));
			assert.equal(r.err, FORBIDDEN, `${n.lang}: after the revocation`);
			checks++;
		}

		// 2. Takeover protection: over the network with right_prefix("admin.") 403, reading works
		for (const n of nodes) {
			for (const argv of [["roots", "ls"], ["roots", "add", rootId], ["roots", "remove", rootId], ["config", "set", "mode=open"]]) {
				const r = await cmd("node", ...argv, ...net(n, "admin.token"));
				assert.match(r.err, /^Fehler: admin\.(roots\.\w+|config\.set): 403 – nicht erlaubt: keines deiner Tokens gewährt diese Methode$/, `${n.lang}: ${argv.join(" ")}: ${r.err}`);
				checks++;
			}
			await ok("node", "config", "get", ...net(n, "admin.token"));
			await ok("node", "groups", "ls", ...net(n, "admin.token"));
			checks += 2;
		}

		// 3. Every admin.* method the same in all three languages, invalid arguments 400
		const rev = new Uint8Array(readFileSync(join(dir, "echo.rev")));
		const stranger = parsePeerIdText(me).slice();
		stranger[stranger.length - 1]! ^= 1; // valid form, but unknown (or invalid: then 400 everywhere)
		const rootBytes = parseRootIdText(rootId);
		const cases: Array<[string, Value[], ((v: Value) => Value)?]> = [
			["admin.status", [], maskStatus],
			["admin.peers", [false], maskPeers],
			["admin.log", [0, false], maskLog],
			["admin.roots.ls", []],
			["admin.roots.add", [rootBytes]],
			["admin.roots.remove", [createRoot(new Uint8Array(32).fill(3), "classic").rootId]],
			["admin.roots.remove", [new Uint8Array(34).fill(0xed)]],
			["admin.groups.set", ["ops", ["echo"], ["contacts."]]],
			["admin.groups.ls", []],
			["admin.groups.remove", ["gibt-es-nicht"]],
			["admin.tokens.ls", []],
			["admin.tokens.put", ["kein token"]],
			["admin.tokens.remove", [new Uint8Array(16)]],
			["admin.revocations.put", [rev]],
			["admin.revocations.put", [new Uint8Array([1, 2, 3])]],
			["admin.privacy.export", [stranger]],
			["admin.privacy.delete", [stranger]],
			["admin.privacy.log", [stranger]],
			// a classic root ID has the bytes of a peer ID: the export names the root in node.json (RF26)
			["admin.privacy.export", [rootBytes]],
			["admin.privacy.delete", [rootBytes]],
			["admin.config.set", [{ limits: { admissionS: 5 } }]],
			// the periods of the log (LF): allowed at the node itself, ipDays follows keepDays
			["admin.config.set", [{ log: { keepDays: 5, ipDays: 6 } }]],
			["admin.config.set", [{ log: { keepDays: 731 } }]],
			["admin.config.set", [{ log: { keepDays: 5 } }]],
			["admin.config.get", []],
		];
		// invalid arguments: one element too many or a wrong type
		// not those these test nodes do not offer: they have no DHT (the DHT tests of each language call that
		// one) and do not renew the network key (interop/keys.ts compares these at real nodes)
		const methods = Object.keys(ADMIN_DESCRIBE).filter((m) => m !== "admin.dht.lookup" && !m.startsWith("admin.key."));
		const invalid: Array<[string, Value[]]> = methods.map((m) => {
			const elems = ((ADMIN_DESCRIBE[m]!.args as { elems: Value[] }).elems ?? []) as Value[];
			return [m, elems.length === 0 ? [1] : [null]];
		});
		const results: Partial<Record<Lang, string[]>> = {};
		for (const n of nodes) {
			const sc = await connectHello({ path: n.local }, { profile: "classic", appKey: "acceptance", seed: SEED, remote: parsePeerIdText(n.peer) }, { features: 0n, manifestHash: CLIENT.manifestHash, tokenRefs: [] });
			const c = serveRpc(sc, CLIENT, {});
			try {
				const lines: string[] = [];
				for (const [m, args, maskValue] of cases) lines.push(`${m} ${await outcome(c, m, args, maskValue)}`);
				for (const [m, args] of invalid) {
					const o = await outcome(c, m, args);
					assert.match(o, /^400 args\[0\]: (type|unknown)$/, `${n.lang} ${m}: ${o}`);
					checks++;
					lines.push(`${m} invalid: ${o}`);
				}
				const d = (await describe(c)) as { [k: string]: Value };
				lines.push(`$describe ${toHex(encodeValue(Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith("admin.")))))}`);
				results[n.lang] = lines;
			} finally {
				closeRpc(c);
			}
		}
		const [first, ...rest] = langs;
		const a = results[first!]!;
		for (const l of rest) {
			const b = results[l]!;
			assert.equal(b.length, a.length, `${l}: ${b.length} lines, ${first}: ${a.length}`);
			for (let i = 0; i < a.length; i++) assert.equal(b[i], a[i], `${l} differs from ${first}`);
			checks++;
		}
		// read: what the cases say (a few samples)
		if (process.env.ABNAHME_ZEILEN) console.log(a.join("\n")); // to look at the compared lines
		assert.ok(a.some((l) => l.startsWith("admin.roots.remove 404")));
		assert.ok(a.some((l) => l === "admin.roots.remove 400 not a valid root ID"));
		assert.ok(a.some((l) => l.startsWith("admin.groups.remove 404")));
		assert.ok(a.some((l) => l.startsWith("admin.tokens.put 400")));
		assert.ok(a.some((l) => l === `admin.revocations.put ok ${toHex(encodeValue(null))}`));
		const inConfig = toHex(encodeValue("roots[0]"));
		assert.ok(a.some((l) => l.startsWith("admin.privacy.export ok ") && l.includes(inConfig)), "the export names the entry in node.json");
		assert.equal(a.filter((l) => l.includes(" invalid: 400 ")).length, methods.length);
		checks++;
		console.log(`acceptance: revocation ${revocationId.slice(0, 16)}…; ${a.length} lines the same in all three languages`);
		return { checks, lines: a.length };
	} finally {
		for (const n of nodes) await stopNode(n.child);
		rmSync(dir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------------------------

if (!process.argv.includes("--no-build")) build();
let failed = 0;
let nodeTotal = 0;
console.log(`alligator node … (${ALLIGATOR}) against fresh nodes:`);
for (const lang of langs) {
	try {
		const n = await nodeChecks(lang);
		nodeTotal += n;
		console.log(`${lang.padEnd(6)}ok (${n} checks)`);
	} catch (e) {
		failed++;
		console.log(`${lang.padEnd(6)}ERROR ✗  ${(e as Error).stack ?? e}`);
	}
}
console.log(failed === 0 ? `admin: all ${nodeTotal} checks passed (alligator node … against ${langs.length} languages, ${same.ts?.length ?? 0} lines the same)` : `admin: ${failed} language(s) failed`);

let acceptFailed = 0;
try {
	const r = await acceptance();
	console.log(`Phase 3b acceptance passed (${r.checks} checks, ${r.lines} lines the same in all three languages)`);
} catch (e) {
	acceptFailed = 1;
	console.log(`Phase 3b acceptance: ERROR ✗  ${(e as Error).stack ?? e}`);
}
process.exit(failed === 0 && acceptFailed === 0 ? 0 : 1);
