/**
 * Own devices across languages (PLANUNG step 4c.6b, EL23–EL25): three real nodes H, L and B
 * (TS `js/src/bin/node.ts`, Go `go/bin/alligator-node`, Rust `alligator run`), each of
 * another language, driven over the local transport.
 * - H invites L with the bit device: both list the other in `admin.invites.devices`.
 * - H invites B (mutual); B's `held/<ref>.from` names L; with B's identity and token a
 *   client calls `node.load.get` at H and at L.
 * - H gives B other groups (`admin.invites.regroup`): B's node fetches each new token itself (`node.invite.changed`,
 *   then `node.invite.renew`). What is taken away ends at H and at L; at H the new groups count without the token.
 * - C redeems at H and at L; revoking C on L reaches H at once (C's H token gives 403).
 * - With H stopped, B renews its H token at L (`node.invite.renew` with the ref) and gets a
 *   token of L's root that works at L, with H in `devices`.
 * - B's node holds a connection to L (it accepts a plain invitation of L); "H lost" on L:
 *   L's token for H and the one L renewed for B are revoked, B gets `node.invite.gone`, marks H lost and revokes its
 *   counter-token for H. L renews the key of the network, too (2.6): H with its own identity
 *   does not even get through the handshake any more.
 * - A contact of L reporting H lost: 403.
 * The rotations (H, L, B) = (ts, go, rust), (go, rust, ts), (rust, ts, go) in both profiles.
 *
 *   node interop/devices.ts               (builds the binaries first)
 *   node interop/devices.ts --no-build    (from interop/run.ts, which built them)
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
	closeRpc,
	connectHello,
	invoke,
	invokeName,
	isCallError,
	LOCAL_PIPE_PREFIX,
	METHOD,
	inviteText,
	parseInvite,
	parseMultiaddr,
	parsePeerIdText,
	type Profile,
	type RpcConn,
	serveRpc,
	toHex,
	tokenRefsOf,
	type Value,
} from "../js/src/main.ts";
import { bundleFromValue } from "../js/src/access.ts";
import { issueInviteToken, loadInviteRoot, METHOD_DEVICES_LOST, METHOD_INVITE_RENEW } from "../js/src/invites.ts";
import { loadHeld, loadHeldFrom } from "../js/src/node.ts";
import { tokenRef } from "../js/src/authorizer.ts";
import { inspectToken } from "../js/src/roots.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const APP_KEY = "interop-devices";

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

/** A node folder with a fresh seed, `invite` and `load`; group visitors may call node.load.get. */
function nodeDir(base: string, name: string, lang: Lang, profile: Profile): Node {
	const dir = join(base, name);
	mkdirSync(dir, { recursive: true });
	const seed = randomBytes(32);
	writeFileSync(join(dir, "node.seed"), toHex(seed) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "node.load.get");\n');
	const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}dev-${name}-${randomBytes(6).toString("hex")}` : join(dir, "node.sock");
	// pq: every new test client needs up to three handshakes (4.1)
	const cfg = { v: 1, seed: "node.seed", appKey: APP_KEY, profile, mdns: false, access: "access.datalog", listen: ["/ip4/127.0.0.1/tcp/0"], local, invite: { groups: ["visitors", "chat"] }, load: true, limits: { connectionsPerPeer: 8, handshakeRate: 100, admissionS: 2, datalogTimeMs: 1000 } };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg, null, 2) + "\n");
	return { lang, dir, local, seed, peer: "", addr: "" };
}

/** Starts a node and reads its peer ID and TCP address from stdout. */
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
	n.peer = n.lang === "rust" ? /node running: (\S+)/.exec(lines[0]!)![1]! : (JSON.parse(lines[0]!) as { peer: string }).peer;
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

/** A connection with an own identity: over the local transport (admin) or TCP. */
async function client(address: { path: string } | string, profile: Profile, remote: string, seed: Uint8Array = randomBytes(32), tokens: ReturnType<typeof loadHeld> = []): Promise<RpcConn> {
	const at = typeof address === "string" ? { host: address.split(":")[0]!, port: Number(address.split(":")[1]) } : address;
	const sc = await connectHello(at, { profile, appKey: APP_KEY, seed, remote: parsePeerIdText(remote) }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	return serveRpc(sc, undefined, { tokens });
}

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return "ok";
	} catch (e) {
		if (!isCallError(e)) return "closed";
		return e.callMessage ? `${e.callCode} ${e.callMessage}` : String(e.callCode);
	}
}

const get = (v: Value, k: string): Value => (v instanceof Map ? v.get(k) : (v as Record<string, Value>)[k])!;

async function until(what: string, f: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (await f()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(what);
}

async function rotation(hl: Lang, ll: Lang, bl: Lang, profile: Profile): Promise<number> {
	let checks = 0;
	const tag = `H=${hl} L=${ll} B=${bl} ${profile}`;
	const base = mkdtempSync(join(tmpdir(), `alligator-devices-${hl}-${ll}-${bl}-${profile}-`));
	const conns: RpcConn[] = [];
	const h = nodeDir(base, "h", hl, profile);
	const l = nodeDir(base, "l", ll, profile);
	const b = nodeDir(base, "b", bl, profile);
	const keep = (c: RpcConn) => (conns.push(c), c);
	try {
		await Promise.all([start(h), start(l), start(b)]);
		const admin = async (n: Node) => keep(await client({ path: n.local }, profile, n.peer));
		const [adminH, adminL, adminB] = [await admin(h), await admin(l), await admin(b)];
		// the invite text with the node's TCP listener (no own record in the test)
		const create = async (adm: RpcConn, n: Node, o: Record<string, Value>) => {
			const v = await invokeName(adm, "admin.invites.create", [{ groups: ["visitors"], ...o }]);
			const [host, port] = n.addr.split(":");
			return { id: get(v, "id") as string, text: inviteText({ ...parseInvite(get(v, "text") as string), addrs: [parseMultiaddr(`/ip4/${host}/tcp/${port}`)] }) };
		};
		const devicesOf = async (adm: RpcConn) => (await invokeName(adm, "admin.invites.devices", [])) as Value[];
		const peerHex = (p: string) => toHex(parsePeerIdText(p));

		// H invites L as an own device: only if L asks for one, then both list the other
		const own = await create(adminH, h, { device: true });
		assert.equal(await codeOf(invokeName(adminL, "admin.invites.accept", [own.text])), "400 an invitation for an own device: accept it only with device", `${tag}: not by itself`);
		const accL = await invokeName(adminL, "admin.invites.accept", [own.text, null, true]);
		assert.equal(get(accL, "device"), true, `${tag}: device`);
		const [dh] = await devicesOf(adminH);
		const [dl] = await devicesOf(adminL);
		assert.equal(toHex(get(dh!, "peer") as Uint8Array), peerHex(l.peer), `${tag}: H knows L`);
		assert.equal(toHex(get(dl!, "peer") as Uint8Array), peerHex(h.peer), `${tag}: L knows H`);
		assert.equal(get(dl!, "lost"), false);
		checks++;

		// H invites B (mutual, 1 h); B's .from names L; B's identity calls at H and at L
		const accB = await invokeName(adminB, "admin.invites.accept", [(await create(adminH, h, { mutual: true, validS: 3600 })).text, ["visitors"]]);
		assert.equal(get(accB, "back"), true);
		let bRef = get(accB, "ref") as Uint8Array;
		const from = loadHeldFrom(join(b.dir, "held"), bRef)!;
		assert.deepEqual(from.devices?.map(toHex), [peerHex(l.peer)], `${tag}: B's .from names L`);
		const heldOf = (r: Uint8Array) => loadHeld(join(b.dir, "held")).filter((x) => toHex(tokenRef(x.token)) === toHex(r));

		// H gives B other groups (2, "Gruppen ändern"); `chat` has no rights here. B's node fetches each token itself
		const hasB = (r: Value) => (get(r, "redeemed") as Value[]).some((x) => toHex(get(x, "peer") as Uint8Array) === peerHex(b.peer));
		const bInvite = async () => ((await invokeName(adminH, "admin.invites.ls", [])) as Value[]).find(hasB)!;
		const bInviteId = get(await bInvite(), "id");
		const regroup = async (...groups: string[]) => Number(await invokeName(adminH, "admin.invites.regroup", [bInviteId, parsePeerIdText(b.peer), groups]));
		const known = new Set([toHex(bRef)]);
		const fetched = async (what: string) => {
			const fresh = () => loadHeld(join(b.dir, "held")).map((x) => tokenRef(x.token)).filter((r) => !known.has(toHex(r)));
			await until(`${tag}: B fetches the token with ${what}`, async () => fresh().length === 1);
			bRef = fresh()[0]!;
			known.add(toHex(bRef));
			assert.deepEqual(loadHeldFrom(join(b.dir, "held"), bRef)!.devices?.map(toHex), [peerHex(l.peer)], `${tag}: the new token names L, too`);
		};
		const loadAt = (c: RpcConn) => codeOf(invokeName(c, "node.load.get", []));
		const asB = async (n: Node, tokens: ReturnType<typeof loadHeld>) => keep(await client(n.addr, profile, n.peer, b.seed, tokens));
		assert.equal(await regroup("chat"), 1, `${tag}: a group taken away revokes the token so far`);
		await fetched("chat");
		assert.equal((await loadAt(await asB(l, heldOf(bRef)))).slice(0, 3), "403", `${tag}: the right is gone at L`);
		assert.equal(await regroup("visitors", "chat"), 0, `${tag}: a group more revokes nothing`);
		await fetched("visitors and chat");
		checks++;

		// a client with B's identity takes the place of B's node at H
		let bTok = heldOf(bRef);
		const bAtH = await asB(h, bTok);
		assert.equal(await loadAt(bAtH), "ok", `${tag}: B at H`);
		let bAtL = await asB(l, bTok);
		assert.equal(await loadAt(bAtL), "ok", `${tag}: B at L with H's token`);
		checks++;

		// the new groups count at H at once, without a new token; at L only the token counts
		assert.equal(await regroup("chat"), 2);
		assert.equal((await loadAt(bAtH)).slice(0, 3), "403", `${tag}: the right is gone at H`);
		await until(`${tag}: the revoked token ends at L`, async () => (await loadAt(bAtL)) !== "ok");
		assert.equal(await regroup("visitors"), 1);
		assert.equal(await loadAt(await asB(h, bTok)), "ok", `${tag}: B at H with a revoked token and the right again`);
		const last = (await invoke(await asB(h, bTok), METHOD_INVITE_RENEW, [bRef])) as Value[];
		bTok = [bundleFromValue(last[1]!)!];
		bAtL = await asB(l, bTok);
		assert.equal(await loadAt(bAtL), "ok", `${tag}: B at L with the token it asked for`);
		const now = await bInvite();
		assert.deepEqual([get(now, "uses"), get((get(now, "redeemed") as Value[]).find((x) => toHex(get(x, "peer") as Uint8Array) === peerHex(b.peer))!, "groups")].map(String), ["0", "visitors"], `${tag}: closed, own groups in the list`);
		checks++;

		// C redeems at H and at L; revoking C on L reaches H at once
		const cSeed = randomBytes(32);
		const cAtH = keep(await client(h.addr, profile, h.peer, cSeed));
		const hRes = (await invoke(cAtH, METHOD.invite, [parseInvite((await create(adminH, h, {})).text).code])) as Value[];
		const cTok = [bundleFromValue(hRes[1]!)!];
		const cl = await create(adminL, l, {});
		const cAtL = keep(await client(l.addr, profile, l.peer, cSeed));
		await invoke(cAtL, METHOD.invite, [parseInvite(cl.text).code]);
		assert.equal(await invokeName(adminL, "admin.invites.revoke", [cl.id]), 1);
		await until(`${tag}: H revokes C too`, async () => (await codeOf(invokeName(keep(await client(h.addr, profile, h.peer, cSeed, cTok)), "node.load.get", []))) !== "ok");
		checks++;

		// a contact of L reporting H lost: 403
		assert.equal(await codeOf(invoke(bAtL, METHOD_DEVICES_LOST, [parsePeerIdText(h.peer)])), "403 not an own device", `${tag}: foreign report`);
		checks++;

		// H stopped: B renews at L, in the last third, and gets a token of L's root that works at L, for as long as H gave it
		await stop(h);
		assert.equal(await codeOf(invoke(bAtL, METHOD_INVITE_RENEW, [tokenRef(bTok[0]!.token)])), "403 not due", `${tag}: not before`);
		const aged = await issueInviteToken(loadInviteRoot(h.dir, profile), { holder: parsePeerIdText(b.peer), groups: ["visitors"], validS: 3600 }, Math.floor(Date.now() / 1000) - 2700);
		const agedAtL = keep(await client(l.addr, profile, l.peer, b.seed, [aged]));
		const renewed = (await invoke(agedAtL, METHOD_INVITE_RENEW, [tokenRef(aged.token)])) as Value[];
		assert.equal(renewed.length, 3, `${tag}: devices in the answer`);
		assert.deepEqual((renewed[2] as Uint8Array[]).map(toHex), [peerHex(h.peer)]);
		const lTok = bundleFromValue(renewed[1]!)!;
		const code = (await inspectToken(lTok.token, renewed[0] as Uint8Array)).blocks[0]!.code;
		assert.ok(code.includes("valid_s(3600)") && code.includes(`via(hex:${peerHex(h.peer)})`), `${tag}: ${code}`);
		assert.deepEqual((await invoke(agedAtL, METHOD_INVITE_RENEW, [tokenRef(aged.token)]) as Value[])[1], renewed[1], `${tag}: the same again`);
		assert.equal(await codeOf(invokeName(keep(await client(l.addr, profile, l.peer, b.seed, [lTok])), "node.load.get", [])), "ok", `${tag}: renewed at L`);
		checks++;

		// B's node holds a connection to L; the clients with B's identity go away
		for (const c of conns.splice(3)) closeRpc(c);
		await invokeName(adminB, "admin.invites.accept", [(await create(adminL, l, {})).text]);
		// "H lost" on L: L revokes its token for H and the one it gave B for a token of H's root, B is told at once
		const lost = await invokeName(adminL, "admin.invites.lost", [parsePeerIdText(h.peer)]);
		assert.equal(get(lost, "revoked"), 2, `${tag}: L's token for H revoked, and the one renewed for it`);
		assert.equal(get(lost, "waiting"), 0, `${tag}: B told at once`);
		assert.equal(get(lost, "renewed"), true, `${tag}: a new key without H`);
		assert.equal(get((await devicesOf(adminL))[0]!, "lost"), true);
		checks++;
		const fromNow = readFileSync(join(b.dir, "held", `${toHex(bRef)}.from`), "utf8");
		assert.match(fromNow, new RegExp(`^lost ${h.peer}$`, "m"), `${tag}: B marks H lost`);
		const ls = (await invokeName(adminB, "admin.invites.ls", [])) as Value[];
		assert.ok(!ls.some((r) => (get(r, "redeemed") as Value[]).some((x) => toHex(get(x, "peer") as Uint8Array) === peerHex(h.peer))), `${tag}: B revoked its counter-token for H`);
		checks++;

		// H with its own identity and tokens can no longer report L lost: no handshake
		const hHeld = loadHeld(join(h.dir, "held"));
		await assert.rejects(client(l.addr, profile, l.peer, h.seed, hHeld), `${tag}: H gets in`);
		checks++;
		return checks;
	} finally {
		for (const x of conns) closeRpc(x);
		for (const n of [h, l, b]) await stop(n);
		rmSync(base, { recursive: true, force: true, maxRetries: 5 });
	}
}

if (!process.argv.includes("--no-build")) build();
let total = 0;
const rotations: Array<[Lang, Lang, Lang]> = [
	["ts", "go", "rust"],
	["go", "rust", "ts"],
	["rust", "ts", "go"],
];
for (const profile of ["classic", "pq"] as Profile[]) {
	for (const [h, l, b] of rotations) {
		const n = await rotation(h, l, b, profile);
		console.log(`devices ${profile} H=${h} L=${l} B=${b}: ${n} checks`);
		total += n;
	}
}
console.log(`devices interop: ${total} checks passed`);
process.exit(0);
