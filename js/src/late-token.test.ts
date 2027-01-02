/**
 * A token that comes while a connection to its peer is being made, or while there is another one than the
 * one it came over (PLANUNG CI45). Same cases as go/late_token_test.go and rust/tests/late_token.rs.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { toHex } from "./bytes.ts";
import { type InviteCreate, createInvite } from "./invites.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { closeRpc, goingAway, invokeName, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { acceptInvite, nodeConns, nodeDial, type RunningNode, runNode, type RunOptions } from "./run.ts";

type T = { after: (f: () => void) => void };
const methods: ServiceMethod[] = [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }];

/** A running node with `invite`; the group visitors may call echo. */
async function start(t: T, b: number, opts: RunOptions = {}): Promise<{ dir: string; n: RunningNode }> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-late-"));
	writeFileSync(join(dir, "node.seed"), toHex(new Uint8Array(32).fill(b)) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "echo");\n');
	const json = { v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, access: "access.datalog", limits: { datalogTimeMs: 1000 }, invite: { groups: ["visitors"] } };
	writeFileSync(join(dir, "node.json"), JSON.stringify(json));
	const n = await runNode(join(dir, "node.json"), { methods, ...opts });
	t.after(() => {
		n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { dir, n };
}

const at = (port: number) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`);
const portOf = (n: RunningNode) => Number(n.addresses[0]!.split(":").at(-1));

function invite(dir: string, a: RunningNode, c: Partial<InviteCreate> = {}): string {
	return createInvite(dir, { groups: ["visitors"], confirm: false }, a.peerId, "test", [at(portOf(a))], { groups: ["visitors"], ...c }, Math.floor(Date.now() / 1000)).text;
}

/** Calls echo and fails if the answer takes as long as an admission that nothing ends early (8.10). */
async function soon(what: string, c: RpcConn): Promise<void> {
	assert.equal(await invokeName(c, "echo", ["hi"], AbortSignal.timeout(8_000)), "hi", what);
}

test("a token that comes while the node dials its peer counts on the new connection (CI45)", async (t) => {
	const { dir, n: a } = await start(t, 1);
	const { n: b } = await start(t, 2);
	// passes one connection on, but only once it may
	let goOn = () => {};
	const may = new Promise<void>((r) => (goOn = r));
	const ends: Socket[] = [];
	let here = () => {};
	const came = new Promise<void>((r) => (here = r));
	const way = createServer((c) => {
		c.on("error", () => {});
		ends.push(c);
		here();
		void may.then(() => {
			const up = connect(portOf(a), "127.0.0.1");
			up.on("error", () => {});
			ends.push(up);
			c.pipe(up).pipe(c);
		});
	});
	await new Promise<void>((r) => way.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const s of ends) s.destroy();
		way.close();
	});
	const dialed = nodeDial(b, a.peerId, [at((way.address() as AddressInfo).port)]);
	await came; // its HELLO is made
	const acc = await acceptInvite(b, invite(dir, a));
	// A forgets the token with the last connection
	closeRpc(acc.conn);
	for (const end = Date.now() + 5_000; nodeConns(a, b.peerId).some((c) => !c.closed); await new Promise((r) => setTimeout(r, 10)))
		assert.ok(Date.now() < end, "A still has the first connection");
	goOn();
	const late = await dialed;
	await soon("over the new connection", late);
	assert.equal(late.shown.size, 1, "the late token is presented");
	// the next connection names it in its HELLO, and nothing more goes out
	const next = await nodeDial(b, a.peerId, [at(portOf(a))]);
	await soon("over the next connection", next);
	assert.equal(next.shown.size, 0, "presented again");
});

test("accepting an invitation counts on every open connection between the two (CI45)", async (t) => {
	let b: RunningNode | undefined;
	let other: RpcConn | undefined;
	// B dials A once more while A still confirms
	const { dir, n: a } = await start(t, 1, {
		onInvite: async () => {
			other = await nodeDial(b!, a.peerId, [at(portOf(a))]);
			return true;
		},
	});
	b = (await start(t, 2)).n;
	const acc = await acceptInvite(b, invite(dir, a, { mutual: true, confirm: true }), { backGroups: ["visitors"] });
	assert.ok(other && other !== acc.conn, "no second connection");
	await soon("B at A", other);
	const back = nodeConns(a, b.peerId).filter((c) => !c.closed && !goingAway(c));
	assert.ok(back.length > 0, "no connection at A");
	for (const c of back) await soon("A at B", c);
});
