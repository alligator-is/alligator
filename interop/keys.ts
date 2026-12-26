/**
 * The network key that renews itself, across languages (SPEC 2.6, PLANUNG GS.5, GS.6): three real
 * nodes A, B and C (TS `js/src/bin/node.ts`, Go `go/bin/alligator-node`, Rust `alligator run`), each
 * of another language, driven over the local transport.
 *
 * People (no root of the network): A is the first node, B an own device of A, C came in with an
 * invitation of A, and X (a client in this script) too.
 * - A stranger with the `appKey` but without a token gets nothing from `node.key.sync`.
 * - C may not renew. B renews and excludes X: A and C have the new key over the open connections,
 *   X is cut off, and its handshake fails at all three.
 * - A reports B lost: A renews within an hour, C hears of it, B gets no handshake any more.
 * - All that is still so after C has started again.
 * - The methods for the key describe themselves and refuse in the same words in every language.
 *
 * Away (as above): A has renewed 87 days ago, while its device B and its guest C were off. Both come
 * back with the old key and fetch the new one, a stranger with the old key gets nothing.
 *
 * Thief (as above): B is a guest of A and C one of B. D, a device of A (always TS), is stolen. The thief
 * gives B a renewal signed by somebody unknown, which readmits D in advance, and B passes it on to C.
 * - A reports D lost: B and C exclude it, and the key of the thief is gone at both, also at C, which has
 *   never seen D.
 *
 * Orphan (as above): B came in through A and C through B. A excludes B, and C has heard of nothing.
 * - A new invitation of A alone changes nothing for C; accepted with `follow` it brings the new key.
 * - A renews the key itself and follows nobody, also if told so.
 *
 * Services (a root manages the network): A has a key that changed 80 days ago, B and C only the old one.
 * - Both come in with the old key and fetch the new one; whoever is excluded in it finds no way in.
 * - A peer whose token has run out gets in with the old key, but no new one.
 *
 * The rotations (A, B, C) = (ts, go, rust), (go, rust, ts), (rust, ts, go) in both profiles.
 *
 *   node interop/keys.ts               (builds the binaries first)
 *   node interop/keys.ts --no-build    (from interop/run.ts, which built them)
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
	closeRpc, CODE, connectHello, createIdentity, createRoot, describe, invoke, invokeName, inviteText, isCallError, issueToken, KIND, LOCAL_PIPE_PREFIX, METHOD,
	parseInvite, parseMultiaddr, parsePeerIdText, peerIdText, type Profile, rootIdText, type RpcConn, serveRpc, ticketText, toHex, tokenRefsOf, type Value,
} from "../js/src/main.ts";
import { bundleFromValue } from "../js/src/access.ts";
import { encodeValue } from "../js/src/cbor.ts";
import { KEY_SYNC_ID } from "../js/src/key-share.ts";
import { saveHeld } from "../js/src/node.ts";
import { createKeyRing, isExcluded, loadKeyRing, makeRenewal, RENEWAL_SPREAD_MS, type RenewalEntry, renewalEntryValue, renewalId, RENEWALS_FILE, ringAt, saveKeyRing, takeRenewal } from "../js/src/renewals.ts";
import { openStream, streamCloseSend, streamRecv, streamResult, streamSend } from "../js/src/rpc.ts";
import type { TokenBundle } from "../js/src/token.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const APP_KEY = "interop-keys";
const DAY = 86_400_000;

type Lang = "ts" | "go" | "rust";
const NODES: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [join(root, "js/src/bin/node.ts")]],
	go: [join(root, `go/bin/alligator-node${exe}`), []],
	rust: [join(root, `target/debug/alligator${exe}`), ["run"]],
};

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/alligator-node${exe}`, "./cmd/alligator-node"], "go"],
		["cargo", ["build", "--quiet", "--bins"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

const running = new Set<ChildProcess>();
process.on("exit", () => {
	for (const c of running) c.kill();
});

type Node = { lang: Lang; dir: string; local: string; seed: Uint8Array; child?: ChildProcess; peer: string; addr: string };

/** A node folder with a fresh seed; everybody admitted may call `node.load.get`. */
function nodeDir(base: string, name: string, lang: Lang, profile: Profile, extra: object): Node {
	const dir = join(base, name);
	mkdirSync(dir, { recursive: true });
	const seed = randomBytes(32);
	writeFileSync(join(dir, "node.seed"), toHex(seed) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "node.load.get");\n');
	const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}key-${name}-${randomBytes(6).toString("hex")}` : join(dir, "node.sock");
	const cfg = {
		v: 1, seed: "node.seed", appKey: APP_KEY, profile, mdns: false, access: "access.datalog", listen: ["/ip4/127.0.0.1/tcp/0"], local, load: true,
		limits: { connectionsPerPeer: 8, handshakeRate: 100, admissionS: 2, datalogTimeMs: 1000 }, ...extra,
	};
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg, null, 2) + "\n");
	return { lang, dir, local, seed, peer: peerIdText(createIdentity(seed, profile).peerId), addr: "" };
}

/** Starts a node and reads its TCP address from stdout. */
async function start(n: Node): Promise<void> {
	const [bin, base] = NODES[n.lang];
	const args = [...base, join(n.dir, "node.json"), ...(n.lang === "rust" ? ["--lang", "en"] : [])];
	const child = spawn(bin, args, { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
	running.add(child);
	child.once("exit", () => running.delete(child));
	const count = n.lang === "rust" ? 2 : 1;
	const lines = await new Promise<string[]>((res, rej) => {
		const got: string[] = [];
		const rl = createInterface({ input: child.stdout! });
		rl.on("line", (l) => {
			got.push(l);
			if (got.length === count) res(got);
		});
		child.once("exit", () => rej(new Error(`node ${n.lang} exited`)));
		child.once("error", rej);
	});
	n.child = child;
	n.addr = n.lang === "rust" ? /listening\s+(\S+)/.exec(lines[1]!)![1]! : (JSON.parse(lines[0]!) as { addresses: string[] }).addresses[0]!;
}

function stop(n: Node): Promise<void> {
	const child = n.child;
	return new Promise((r) => {
		if (!child || child.exitCode !== null || child.signalCode !== null) return r();
		child.once("exit", () => r());
		child.kill();
	});
}

const get = (v: Value, k: string): Value => (v instanceof Map ? v.get(k) : (v as Record<string, Value>)[k])!;

async function until(what: string, f: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (await f()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`not reached: ${what}`);
}

async function rotation(langs: [Lang, Lang, Lang], profile: Profile, scene: (x: Scene) => Promise<void>): Promise<number> {
	const base = mkdtempSync(join(tmpdir(), `alligator-keys-${langs.join("-")}-${profile}-`));
	const conns: RpcConn[] = [];
	const nodes: Node[] = [];
	const x: Scene = {
		profile, tag: `${scene.name} A=${langs[0]} B=${langs[1]} C=${langs[2]} ${profile}`, checks: 0,
		node: (i, extra) => {
			const n = nodeDir(base, "abcd"[i]!, langs[i] ?? "ts", profile, extra);
			nodes.push(n);
			return n;
		},
		client: async (n, seed = randomBytes(32), tokens = [], appKey = APP_KEY) => {
			const at = typeof n === "object" && "path" in n ? n : { host: n.addr.split(":")[0]!, port: Number(n.addr.split(":")[1]) };
			const sc = await connectHello(at, { profile, appKey, seed, remote: parsePeerIdText(n.peer) }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
			const c = serveRpc(sc, undefined, { tokens });
			conns.push(c);
			return c;
		},
	};
	try {
		await scene(x);
		return x.checks;
	} catch (e) {
		throw new Error(`${x.tag}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
	} finally {
		for (const c of conns) closeRpc(c);
		for (const n of nodes) await stop(n);
		rmSync(base, { recursive: true, force: true, maxRetries: 5 });
	}
}

type Scene = {
	profile: Profile; tag: string; checks: number;
	node: (i: 0 | 1 | 2 | 3, extra: object) => Node;
	client: (n: Node | { path: string; peer: string }, seed?: Uint8Array, tokens?: TokenBundle[], appKey?: string) => Promise<RpcConn>;
};

const adminOf = (x: Scene, n: Node) => x.client({ path: n.local, peer: n.peer });
const keyStatus = (admin: RpcConn) => invokeName(admin, "admin.key.status", []);
const code = (p: Promise<unknown>) => p.then(() => 0, (e: unknown) => (isCallError(e) ? e.callCode : -1));

/** Asks for renewals as a peer that has none: refused, or cut off because it is never admitted (8.10). */
async function getsNothing(x: Scene, c: RpcConn, who: string): Promise<void> {
	const got = await code((async () => {
		const st = await openStream(c, KEY_SYNC_ID, KIND.duplex, [[]]);
		streamCloseSend(st);
		await streamRecv(st);
	})());
	assert.ok(got === CODE.forbidden || got === CODE.connectionLost, `${who} asks for the key: ${got}`);
	x.checks++;
}

/** X can no longer open a connection. */
async function shutOut(x: Scene, n: Node, seed: Uint8Array, tokens: TokenBundle[], appKey?: string): Promise<void> {
	await assert.rejects(async () => {
		const c = await x.client(n, seed, tokens, appKey);
		await invoke(c, METHOD.ping, []);
	}, (e: unknown) => !isCallError(e) || e.callCode === 0 || e.callCode >= 500, `${n.lang}: the excluded one gets in`);
	x.checks++;
}

/** The methods for the key say the same in every language: their description, and what they refuse. */
async function sameMethods(x: Scene, admins: RpcConn[]): Promise<void> {
	const wrong: Array<[string, Value[]]> = [
		["admin.key.status", [1]],
		["admin.key.renew", [null]],
		["admin.key.renew", [{ out: ["x"] }]],
		["admin.key.renew", [{ soon: true }]],
		["admin.key.renew", [{ out: [new Uint8Array(3)] }]],
	];
	const said = await Promise.all(admins.map(async (c) => {
		const d = (await describe(c)) as { [k: string]: Value };
		const lines = ["admin.key.status", "admin.key.renew", "node.key.sync"].map((m) => toHex(encodeValue(d[m]!)));
		for (const [m, args] of wrong) lines.push(await invokeName(c, m, args).then(() => `${m} ok`, (e: unknown) => (isCallError(e) ? `${m} ${e.callCode} ${e.callMessage}` : String(e))));
		return lines;
	}));
	for (const lines of said.slice(1)) assert.deepEqual(lines, said[0]);
	if (process.env.KEYS_LINES) console.log(said[0]!.join("\n")); // to look at the compared lines
	x.checks++;
}

async function people(x: Scene): Promise<void> {
	const invite = { invite: { groups: ["visitors"] } };
	const [a, b, c] = [x.node(0, invite), x.node(1, invite), x.node(2, invite)];
	await Promise.all([a, b, c].map(start));
	const [adminA, adminB, adminC] = [await adminOf(x, a), await adminOf(x, b), await adminOf(x, c)];
	const invited = async (o: Record<string, Value>) => {
		const v = await invokeName(adminA, "admin.invites.create", [{ groups: ["visitors"], ...o }]);
		const [host, port] = a.addr.split(":");
		return inviteText({ ...parseInvite(get(v, "text") as string), addrs: [parseMultiaddr(`/ip4/${host}/tcp/${port}`)] });
	};
	await invokeName(adminB, "admin.invites.accept", [await invited({ device: true }), null, true]);
	await invokeName(adminC, "admin.invites.accept", [await invited({})]);
	const seedX = randomBytes(32);
	const answer = (await invoke(await x.client(a, seedX), METHOD.invite, [parseInvite(await invited({})).code])) as Value[];
	const tokensX = [bundleFromValue(answer[1]!)!];
	const peerX = createIdentity(seedX, x.profile).peerId;
	const asX = await x.client(a, seedX, tokensX);
	await invokeName(asX, "node.load.get", []);

	const roles = await Promise.all([adminA, adminB, adminC].map(async (n) => get(await keyStatus(n), "role")));
	assert.deepEqual(roles, ["leads", "leads", "follows"]);
	await sameMethods(x, [adminA, adminB]);
	await getsNothing(x, await x.client(a), "a stranger with the key");
	assert.equal(await code(invokeName(adminC, "admin.key.renew", [])), CODE.badRequest, "a guest renews");
	x.checks += 2;

	// B excludes X; A and C hear of it over the open connections
	const from = get(await invokeName(adminB, "admin.key.renew", [{ out: [peerX] }]), "from") as number;
	assert.ok(Math.abs(from - Date.now() - RENEWAL_SPREAD_MS) < 60_000, "in 7 days");
	const next = async (n: RpcConn) => get(await keyStatus(n), "next");
	for (const [name, n] of [["A", adminA], ["C", adminC]] as const) await until(`${name} has the new key`, async () => (await next(n)) === from);
	assert.deepEqual((get(await keyStatus(adminB), "out") as Value[]).map((o) => toHex(get(o, "peer") as Uint8Array)), [toHex(peerX)]);
	assert.deepEqual((get(await keyStatus(adminC), "out") as Value[]).map((o) => get(o, "peer")), [null], "only a hash goes through the network");
	await until("X is cut off", async () => (await code(invokeName(asX, "node.load.get", []))) !== 0);
	x.checks += 5;
	for (const n of [a, b, c]) await shutOut(x, n, seedX, tokensX);

	// B is lost: A renews at once, C hears of it, B is out
	const lost = await invokeName(adminA, "admin.invites.lost", [parsePeerIdText(b.peer)]);
	assert.equal(get(lost, "renewed"), true);
	const soon = (await next(adminA)) as number;
	assert.ok(soon - Date.now() <= 3_600_000, "within an hour");
	await until("C has the key after the loss", async () => (await next(adminC)) === soon);
	x.checks += 3;
	for (const n of [a, c]) await shutOut(x, n, b.seed, []);

	// the same after a new start
	await stop(c);
	await start(c);
	const again = await adminOf(x, c);
	// X, B and the invitation root of B
	assert.deepEqual([get(await keyStatus(again), "role"), await next(again), (get(await keyStatus(again), "out") as Value[]).length], ["follows", soon, 3]);
	x.checks++;
	await shutOut(x, c, seedX, tokensX);
}

const ringOf = (n: Node) => (existsSync(join(n.dir, RENEWALS_FILE)) ? loadKeyRing(join(n.dir, RENEWALS_FILE), APP_KEY) : createKeyRing(APP_KEY));

/** Hands over a renewal that the other side does not know yet. */
async function handOver(c: RpcConn, entry: RenewalEntry, key: string): Promise<void> {
	const st = await openStream(c, KEY_SYNC_ID, KIND.duplex, [[renewalId(entry.note)]]);
	assert.equal(((await streamRecv(st)).value as Value[]).length, 1);
	await streamSend(st, [renewalEntryValue(entry), [key], []]);
	streamCloseSend(st);
	await streamResult(st);
}

/** A stolen device readmits itself in advance, through two nodes that are honest. */
async function thief(x: Scene): Promise<void> {
	const invite = { invite: { groups: ["visitors"] } };
	const [a, b, c, d] = [x.node(0, invite), x.node(1, invite), x.node(2, invite), x.node(3, invite)];
	await Promise.all([a, b, c, d].map(start));
	const admins = await Promise.all([a, b, c, d].map((n) => adminOf(x, n)));
	const join2 = async (from: number, to: number, device: boolean) => {
		const v = await invokeName(admins[from]!, "admin.invites.create", [{ groups: ["visitors"], device }]);
		const [host, port] = [a, b][from]!.addr.split(":");
		await invokeName(admins[to]!, "admin.invites.accept", [inviteText({ ...parseInvite(get(v, "text") as string), addrs: [parseMultiaddr(`/ip4/${host}/tcp/${port}`)] }), null, device]);
	};
	await join2(0, 3, true);
	await join2(0, 1, false);
	await join2(1, 2, false);
	await stop(d);

	const [evil, stolen] = ["interop-evil", parsePeerIdText(d.peer)];
	const { entry } = makeRenewal(createKeyRing(APP_KEY), { identity: createIdentity(randomBytes(32), x.profile) }, Date.now() + 4 * 60_000, { fast: true, back: [stolen] }, evil);
	await handOver(await x.client(b, d.seed), entry, evil);
	const knows = (n: Node) => ringAt(ringOf(n), Date.now()).accept.includes(evil);
	await until("B and C have the key of the thief", async () => knows(b) && knows(c));
	assert.deepEqual([b, c].map((n) => ringOf(n).renewals[0]!.by.length), [1, 2], "on whose word");
	assert.equal(knows(a), false, "A does not take it from its guest");
	x.checks += 4;

	await invokeName(admins[0]!, "admin.invites.lost", [stolen]);
	const soon = get(await keyStatus(admins[0]!), "next");
	for (const [n, admin] of [[b, admins[1]!], [c, admins[2]!]] as const) {
		await until(`${n.lang} has the key after the loss`, async () => get(await keyStatus(admin), "next") === soon);
		await until(`${n.lang} has written it`, async () => isExcluded(ringOf(n), stolen));
		assert.deepEqual([ringOf(n).renewals.length, knows(n)], [1, false], `${n.lang}: the renewal of the thief is gone`);
		x.checks += 2;
	}
	await shutOut(x, b, d.seed, []);
}

/** With a root: a stolen node readmits itself in advance, and B renews before it hears that A excludes it. */
async function copied(x: Scene): Promise<void> {
	const net = createRoot(randomBytes(32), x.profile);
	const token = (holder: Uint8Array) => issueToken(net, { holder, rights: ["node.load.get", "node.key.renew"], expires: new Date(Date.now() + 90 * DAY) });
	const nodes = [x.node(0, { roots: [rootIdText(net.rootId)] }), x.node(1, { roots: [rootIdText(net.rootId)] }), x.node(2, { roots: [rootIdText(net.rootId)] })] as const;
	const [a, b, c] = nodes;
	for (const n of nodes) {
		mkdirSync(join(n.dir, "held"), { recursive: true });
		saveHeld(join(n.dir, "held"), await token(parsePeerIdText(n.peer)));
		await start(n);
	}
	const seedX = randomBytes(32);
	const stolen = createIdentity(seedX, x.profile);
	const tokenX = await token(stolen.peerId);
	const { entry } = makeRenewal(createKeyRing(APP_KEY), { identity: stolen, token: tokenX }, Date.now() + 4 * 60_000, { fast: true, back: [stolen.peerId] }, "interop-evil");
	await handOver(await x.client(b, seedX, [tokenX]), entry, "interop-evil");
	await invokeName(await adminOf(x, b), "admin.key.renew", [{}]);
	await invokeName(await adminOf(x, a), "admin.key.renew", [{ fast: true, out: [stolen.peerId] }]);
	const by = (n: Node, signer: Node) => ringOf(n).renewals.some((r) => peerIdText(r.renewal.signer) === signer.peer);
	await until("A and B have written their renewals", async () => by(a, a) && by(b, b));

	// only now they meet: B connects to A, and C to B
	for (const [n, to] of [[b, a], [c, b]] as const) {
		await stop(n);
		const file = join(n.dir, "node.json");
		const [host, port] = to.addr.split(":");
		const ticket = ticketText({ peerId: parsePeerIdText(to.peer), addrs: [parseMultiaddr(`/ip4/${host}/tcp/${port}`)] });
		writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), connect: { pkarr: false, lookup: false, punch: false, keep: [ticket] } }));
		await start(n);
	}
	for (const n of nodes) {
		await until(`${n.lang} has the renewals of A and B`, async () => by(n, a) && by(n, b));
		assert.deepEqual([isExcluded(ringOf(n), stolen.peerId), ringOf(n).renewals.length], [true, 2], `${n.lang}: the stolen node stays excluded`);
		x.checks += 2;
		await shutOut(x, n, seedX, [tokenX]);
	}
}

/** C came in through B, and A excludes B: C stays in if it follows A from now on. */
async function orphan(x: Scene): Promise<void> {
	const invite = { invite: { groups: ["visitors"] } };
	const [a, b, c] = [x.node(0, invite), x.node(1, invite), x.node(2, invite)];
	await Promise.all([a, b, c].map(start));
	const [adminA, adminB, adminC] = await Promise.all([a, b, c].map((n) => adminOf(x, n)));
	const accept = async (from: Node, admin: RpcConn, to: RpcConn, ...more: Value[]) => {
		const v = await invokeName(admin, "admin.invites.create", [{ groups: ["visitors"], net: true }]);
		const [host, port] = from.addr.split(":");
		return invokeName(to, "admin.invites.accept", [inviteText({ ...parseInvite(get(v, "text") as string), addrs: [parseMultiaddr(`/ip4/${host}/tcp/${port}`)] }), ...more]);
	};
	await accept(a, adminA!, adminB!);
	await accept(b, adminB!, adminC!);
	await invokeName(adminA!, "admin.key.renew", [{ out: [parsePeerIdText(b.peer)] }]);
	const next = async (admin: RpcConn) => get(await keyStatus(admin), "next");
	const soon = await next(adminA!);
	assert.ok(soon, "A has renewed");
	await accept(a, adminA!, adminC!);
	await new Promise((r) => setTimeout(r, 500));
	assert.notEqual(await next(adminC!), soon, "C still follows B");
	await accept(a, adminA!, adminC!, null, false, true);
	await until(`${c.lang} has the key of A`, async () => (await next(adminC!)) === soon);
	await until(`${c.lang} knows that B is excluded`, async () => existsSync(join(c.dir, RENEWALS_FILE)) && isExcluded(ringOf(c), parsePeerIdText(b.peer)));
	await assert.rejects(accept(c, adminC!, adminA!, null, false, true), /follows nobody/, `${a.lang} follows nobody`);
	x.checks += 5;
}

/** A renews 87 days ago, while its device B and its guest C are off: both come back with the old key. */
async function away(x: Scene): Promise<void> {
	const invite = { invite: { groups: ["visitors"] } };
	const [a, b, c] = [x.node(0, invite), x.node(1, invite), x.node(2, invite)];
	await Promise.all([a, b, c].map(start));
	const adminA = await adminOf(x, a);
	const [host, port] = a.addr.split(":");
	const at = parseMultiaddr(`/ip4/${host}/tcp/${port}`);
	for (const [n, device] of [[b, true], [c, false]] as const) {
		const v = await invokeName(adminA, "admin.invites.create", [{ groups: ["visitors"], device }]);
		await invokeName(await adminOf(x, n), "admin.invites.accept", [inviteText({ ...parseInvite(get(v, "text") as string), addrs: [at] }), null, device]);
	}
	await Promise.all([a, b, c].map(stop));
	const ring = createKeyRing(APP_KEY);
	const { entry, key } = makeRenewal(ring, { identity: createIdentity(a.seed, x.profile) }, Date.now() - RENEWAL_SPREAD_MS - 80 * DAY);
	assert.equal(takeRenewal(ring, entry, [key], Date.now(), () => true), "ok");
	saveKeyRing(join(a.dir, RENEWALS_FILE), ring);
	await start(a);
	const [h, p] = a.addr.split(":");
	const ticket = ticketText({ peerId: parsePeerIdText(a.peer), addrs: [parseMultiaddr(`/ip4/${h}/tcp/${p}`)] });
	for (const n of [b, c]) {
		const file = join(n.dir, "node.json");
		writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), connect: { pkarr: false, lookup: false, punch: false, keep: [ticket] } }));
		await start(n);
		await until(`${n.lang} is back and has the key`, async () => existsSync(join(n.dir, RENEWALS_FILE)) && ringAt(loadKeyRing(join(n.dir, RENEWALS_FILE), APP_KEY), Date.now()).active === key);
		x.checks++;
	}
	// a stranger does not get in like that, not even with the old key
	await getsNothing(x, await x.client(a), "a stranger with the old key");
}

async function services(x: Scene): Promise<void> {
	const net = createRoot(randomBytes(32), x.profile);
	const trust = { roots: [rootIdText(net.rootId)] };
	const token = (holder: Uint8Array, ms: number) => issueToken(net, { holder, rights: ["node.load.get"], expires: new Date(Date.now() + ms) });
	const seedX = randomBytes(32);
	const peerX = createIdentity(seedX, x.profile).peerId;
	const tokensX = [await token(peerX, DAY)];
	const at = Date.now() - RENEWAL_SPREAD_MS - 80 * DAY;
	const ring = createKeyRing(APP_KEY);
	const { entry, key } = makeRenewal(ring, { root: net }, at, { out: [peerX] });
	assert.equal(takeRenewal(ring, entry, [key], Date.now(), () => true), "ok");

	const a = x.node(0, trust);
	saveKeyRing(join(a.dir, RENEWALS_FILE), ring);
	await start(a);
	const [host, port] = a.addr.split(":");
	const ticket = ticketText({ peerId: parsePeerIdText(a.peer), addrs: [parseMultiaddr(`/ip4/${host}/tcp/${port}`)] });
	for (const i of [1, 2] as const) {
		const n = x.node(i, { ...trust, connect: { pkarr: false, lookup: false, punch: false, keep: [ticket] } });
		mkdirSync(join(n.dir, "held"), { recursive: true });
		saveHeld(join(n.dir, "held"), await token(parsePeerIdText(n.peer), DAY));
		const started = Date.now();
		await start(n);
		const admin = await adminOf(x, n);
		// it applies in the network for 80 days, but here only since the node has it
		await until(`${n.lang} fetches the key`, async () => (get(await keyStatus(admin), "since") as number) >= started);
		// written right after the answer changes
		await until(`the file of ${n.lang} names the new key`, async () => ringAt(loadKeyRing(join(n.dir, RENEWALS_FILE), APP_KEY), Date.now()).active === key);
		assert.equal(get(await keyStatus(admin), "role"), "right");
		x.checks += 3;
		for (const k of [APP_KEY, key]) await shutOut(x, n, seedX, tokensX, k);
	}
	for (const k of [APP_KEY, key]) await shutOut(x, a, seedX, tokensX, k);
	// the old key opens the handshake, a token that has run out opens nothing more
	const seedY = randomBytes(32);
	const old = [await token(createIdentity(seedY, x.profile).peerId, -60_000)];
	await getsNothing(x, await x.client(a, seedY, old), "a token that has run out");
}

if (!process.argv.includes("--no-build")) build();
const ROTATIONS: Array<[Lang, Lang, Lang]> = [["ts", "go", "rust"], ["go", "rust", "ts"], ["rust", "ts", "go"]];
// `--only ts`: all three nodes in this language
const only = process.argv.includes("--only") ? (process.argv[process.argv.indexOf("--only") + 1] as Lang) : undefined;
const rotations: Array<[Lang, Lang, Lang]> = only ? [[only, only, only]] : ROTATIONS;
let total = 0;
for (const profile of ["classic", "pq"] as Profile[]) {
	// every scene has nodes and folders of its own
	const rows = await Promise.all(rotations.flatMap((langs) => [people, thief, copied, orphan, away, services].map(async (scene) => ({ langs, name: scene.name, n: await rotation(langs, profile, scene) }))));
	for (const { langs: [a, b, c], name, n } of rows) {
		console.log(`keys ${profile} ${name} A=${a} B=${b} C=${c}: ${n} checks`);
		total += n;
	}
}
console.log(`keys interop: ${total} checks passed`);
process.exit(0);
