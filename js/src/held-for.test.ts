/**
 * Own tokens per remote peer (SPEC 8.7, PLANUNG EL26): the HELLO, `$token` and `$present`
 * carry only the tokens that may apply at the remote side, those bound to it first, at most 8.
 * A node holding more than 8 tokens can still dial with metadata level 1.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { createIdentity } from "./identity.ts";
import { createInvite, heldFor } from "./invites.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, type NodeSetup, saveHeld, saveHeldFrom } from "./node.ts";
import { invokeName, type ServiceMethod } from "./rpc.ts";
import { createRoot, issueToken } from "./roots.ts";
import { runNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const peer = (b: number) => createIdentity(seed(b), "classic").peerId;
const EXP = new Date(Date.now() + 86_400_000);
const methods: ServiceMethod[] = [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }];

function tempDir(t: T): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-heldfor-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** A token for `holder` from the root with seed `r` (the selection reads only the ref). */
const token = async (r: number, holder: Uint8Array) => (await issueToken(createRoot(seed(r), "classic"), { holder, rights: ["echo"], expires: EXP })) as TokenBundle;
const refs = (bs: TokenBundle[]) => bs.map((b) => toHex(tokenRef(b.token))).sort();

test("heldFor: tokens bound to the peer first, then unbound ones, never those of other nodes, at most 8", async (t) => {
	const dir = tempDir(t);
	const path = join(dir, "node.json");
	const me = peer(1);
	const hd = heldDir(path);
	const held: TokenBundle[] = [];
	// 9 tokens of invitations from 9 inviting nodes (peers 10–18)
	for (let k = 0; k < 9; k++) {
		const b = await token(40 + k, me);
		saveHeld(hd, b);
		saveHeldFrom(hd, tokenRef(b.token), { peer: peer(10 + k), at: 1 });
		held.push(b);
	}
	// one of them with own devices, one of those lost
	const dev = held[0]!;
	saveHeldFrom(hd, tokenRef(dev.token), { peer: peer(10), at: 1, devices: [peer(20), peer(21)], lost: [peer(21)] });
	// one token without .from (e.g. issued by hand)
	const open = await token(60, me);
	saveHeld(hd, open);
	held.push(open);
	const n = { path, held } as unknown as NodeSetup;

	for (let k = 0; k < 9; k++) assert.deepEqual(refs(heldFor(n, peer(10 + k))), refs([held[k]!, open]), `inviter ${k}`);
	assert.deepEqual(refs(heldFor(n, peer(20))), refs([dev, open]), "own device of the inviter");
	assert.deepEqual(refs(heldFor(n, peer(21))), refs([open]), "a lost device gets nothing bound");
	assert.deepEqual(refs(heldFor(n, peer(99))), refs([open]), "a stranger: only the unbound one");

	// 9 unbound tokens: 8, bound ones before them
	const many: TokenBundle[] = [held[3]!];
	for (let k = 0; k < 9; k++) many.push(await token(70 + k, me));
	for (const b of many.slice(1)) saveHeld(hd, b);
	const m = { path, held: many } as unknown as NodeSetup;
	const got = heldFor(m, peer(13));
	assert.equal(got.length, 8);
	assert.equal(toHex(tokenRef(got[0]!.token)), toHex(tokenRef(held[3]!.token)), "the bound one first");
	assert.equal(heldFor(m, peer(99)).length, 8);
});

test("a node with more than 8 tokens still dials with metadata level 1 and is admitted (EL26)", async (t) => {
	const aDir = tempDir(t);
	const bDir = tempDir(t);
	for (const [dir, b, extra] of [
		[aDir, 1, { invite: { groups: ["visitors"] }, metadata: 1 }],
		[bDir, 2, { metadata: 1 }],
	] as const) {
		writeFileSync(join(dir, "node.seed"), toHex(seed(b)) + "\n");
		writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "echo");\n');
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, access: "access.datalog", limits: { datalogTimeMs: 1000 }, ...extra }));
	}
	// B already holds 9 tokens of other inviting nodes and 2 unbound ones
	const hd = join(bDir, "held");
	const bound: TokenBundle[] = [];
	for (let k = 0; k < 9; k++) {
		const b = await token(40 + k, peer(2));
		saveHeld(hd, b);
		saveHeldFrom(hd, tokenRef(b.token), { peer: peer(10 + k), at: 1 });
		bound.push(b);
	}
	const open: TokenBundle[] = [];
	for (let k = 0; k < 2; k++) open.push(await token(60 + k, peer(2)));
	for (const b of open) saveHeld(hd, b);

	const a = await runNode(join(aDir, "node.json"), { methods });
	t.after(() => void a.close());
	const b = await runNode(join(bDir, "node.json"));
	t.after(() => void b.close());
	const port = a.addresses[0]!.split(":").at(-1);
	const ma = parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`);
	const { text } = createInvite(aDir, { groups: ["visitors"], confirm: false }, a.peerId, "test", [ma], { groups: ["visitors"], validS: 3600 }, Math.floor(Date.now() / 1000));
	// before EL26 the HELLO had 11 refs here, more than 8: dialing A failed
	const acc = await b.acceptInvite(text);
	assert.equal(await invokeName(acc.conn, "echo", ["via the invitation"]), "via the invitation");

	// B answers: HELLO_R names only the tokens for the dialing peer (inviter 3 and A, both
	// admitted as known peers, IG9), never those of the others
	const bPort = Number(b.addresses[0]!.split(":").at(-1));
	const hex = (rs: Uint8Array[]) => rs.map(toHex).sort();
	for (const [s, want] of [
		[13, [bound[3]!, ...open]],
		[1, [...open]],
	] as const) {
		const sc = await connectHello({ host: "127.0.0.1", port: bPort }, { profile: "classic", appKey: "test", seed: seed(s), remote: b.peerId }, { features: 1n, tokenRefs: [] });
		const got = hex(sc.remoteHello!.tokenRefs);
		sc.socket.destroy();
		const expect = s === 1 ? [...refs([...want]), toHex(acc.ref)].sort() : refs([...want]);
		assert.deepEqual(got, expect, `HELLO_R for seed ${s}`);
	}
});
