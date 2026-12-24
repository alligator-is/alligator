import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, createTokenStore, storeGet, storePut, tokenRefsOf, type Access } from "./access.ts";
import { addToken, createAuthorizer, peerTokenCount, revoke, tokenRef, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createRoot, inspectToken, issueToken } from "./roots.ts";
import { admitIfTokens } from "./rpc-access.ts";
import { bufferedBytes, closeRpc, CODE, createService, describe, GOAWAY, goawayRpc, invoke, invokeName, openCalls, isCallError, openStream, presentTokens, serveRpc, streamCancel, streamCloseSend, streamResult, streamSend, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { connectHello, recv, send, type AcceptOptions } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const client = createIdentity(seed(1), "classic").peerId;
const server = createIdentity(seed(2), "classic").peerId;
const root = createRoot(seed(7), "classic");
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: server };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
const EXP = new Date(Date.now() + 30 * 86_400_000);
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);

const service = createService([
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{ name: "secret", id: 9, handler: () => "secret" },
]);

async function access(o: { mode?: "closed" | "open"; dir?: string; admissionMs?: number } = {}): Promise<Access> {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
	return createAccess(az, { mode: o.mode, store: createTokenStore(o.dir), admissionMs: o.admissionMs ?? 2000 });
}

async function start(t: T, a: Access, conns: RpcConn[] = [], svc = service): Promise<number> {
	const node = serveNode(svc, { accept: acceptOpts, rpc: { access: a }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	return (node.address() as AddressInfo).port;
}

async function dial(t: T, port: number, tokens: TokenBundle[], refs = tokenRefsOf(tokens)): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: refs });
	const c = serveRpc(sc, service, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

const echoToken = async (holder = client) => (await issueToken(root, { holder, rights: ["echo"], expires: EXP })) as TokenBundle;

test("access: token in HELLO, 403 without right, store on disk", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-tokens-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const a = await access({ dir });
	const port = await start(t, a);
	const tok = await echoToken();
	const c = await dial(t, port, [tok]);
	assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
	await assert.rejects(invokeName(c, "secret"), (e) => codeOf(e) === CODE.forbidden);
	assert.ok(await describe(c));
	assert.deepEqual(readdirSync(dir), [toHex(tokenRef(tok.token))]);
	// Second connection: token from the store, the client no longer delivers it.
	const c2 = await dial(t, port, [], [tokenRef(tok.token)]);
	assert.equal(await invokeName(c2, "echo", ["again"]), "again");
	// With the last connection the peer's tokens are dropped (8.5).
	closeRpc(c);
	closeRpc(c2);
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(peerTokenCount(a.authorizer, client), 0);
	// A new store on the same directory knows the token.
	assert.ok(storeGet(createTokenStore(dir), tokenRef(tok.token)));
});

test("access: closed mode defers calls, $present admits", async (t) => {
	const port = await start(t, await access());
	const c = await dial(t, port, []);
	let done = false;
	const p = invokeName(c, "echo", ["later"]).finally(() => (done = true));
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(done, false, "no response before admission");
	await presentTokens(c, [await echoToken()]);
	assert.equal(await p, "later");
});

test("access: $goaway loses no deferred call (6.6, 8.10)", async (t) => {
	const a = await access();
	const conns: RpcConn[] = [];
	const port = await start(t, a, conns);
	const until = async (cond: () => boolean) => {
		for (const end = Date.now() + 3000; !cond(); ) {
			assert.ok(Date.now() < end, "not in time");
			await new Promise((r) => setTimeout(r, 5));
		}
	};
	// the own $goaway: the call did not run and may be repeated elsewhere
	const c = await dial(t, port, []);
	const refused = assert.rejects(invoke(c, 8, ["a"]), (e) => codeOf(e) === CODE.goingAway);
	await until(() => conns.length === 1 && openCalls(conns[0]!) === 1);
	await goawayRpc(conns[0]!, GOAWAY.duplicate);
	await refused;
	// the $goaway of the caller: its call still runs
	const c2 = await dial(t, port, []);
	const answer = invoke(c2, 8, ["b"]);
	await until(() => conns.length === 2 && openCalls(conns[1]!) === 1);
	const done = goawayRpc(c2, GOAWAY.duplicate);
	await until(() => conns[1]!.goawayRecv !== undefined);
	assert.equal(addToken(a.authorizer, client, await echoToken()), "ok");
	admitIfTokens(conns[1]!);
	assert.equal(await answer, "b");
	await done;
});

test("access: $goaway before the tokens were fetched: a waiting call gets 421 at once (DX18)", async (t) => {
	// `$token` is answered with 421: the caller will not be admitted here, so it need not wait for the deadline
	const port = await start(t, await access({ admissionMs: 5000 }));
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf([await echoToken()]) });
	t.after(() => sc.socket.destroy());
	const say = (...fs: Frame[]) => send(sc, encodeFrames(fs));
	say({ type: "call", id: 1, method: 8, args: ["a"] }, { type: "notify", method: METHOD.goaway, args: [GOAWAY.duplicate] });
	const late = setTimeout(() => sc.socket.destroy(), 3000);
	t.after(() => clearTimeout(late));
	for (;;) {
		for (const f of decodeFrames(await recv(sc))) {
			if (f.type === "call") say({ type: "error", id: f.id, code: CODE.goingAway }); // $token
			else if (f.type !== "notify" && f.type !== "pad" && f.id === 1) return assert.deepEqual(f, { type: "error", id: 1, code: CODE.goingAway });
		}
	}
});

test("access: what arrives for a deferred call is kept, a cancelled one never runs (6.2, 8.10)", async (t) => {
	let runs = 0;
	const join: ServiceMethod = {
		name: "join",
		id: 10,
		kind: KIND.input,
		stream: async (_c, input) => {
			runs++;
			let s = "";
			for await (const v of input) s += v;
			return s;
		},
	};
	const conns: RpcConn[] = [];
	const port = await start(t, await access(), conns, createService([join]));
	const tok = (await issueToken(root, { holder: client, rights: ["join"], expires: EXP })) as TokenBundle;
	const send = async (c: RpcConn, text: string) => {
		const s = await openStream(c, 10, KIND.input);
		for (const x of text) await streamSend(s, x);
		return s;
	};
	// the node still has to fetch the token from the HELLO when the items arrive
	const c = await dial(t, port, [tok]);
	const s = await send(c, "abc");
	streamCloseSend(s);
	assert.equal(await streamResult(s), "abc");
	closeRpc(c);
	await new Promise((r) => setTimeout(r, 100));

	// not admitted yet: a cancelled call is answered at once and its ID is free again
	const d = await dial(t, port, []);
	const gone = await send(d, "xyz");
	await new Promise((r) => setTimeout(r, 100));
	assert.ok(bufferedBytes(conns[1]!) > 0, "counts in the byte budget");
	streamCancel(gone);
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(d.out.size, 0, "answered");
	assert.equal(bufferedBytes(conns[1]!), 0);
	const again = await send(d, "de");
	assert.equal(again.entry.id, gone.entry.id);
	await presentTokens(d, [tok]);
	await streamSend(again, "f");
	streamCloseSend(again);
	assert.equal(await streamResult(again), "def");
	assert.equal(runs, 2);
	assert.equal(bufferedBytes(conns[1]!), 0);
});

test("access: without a valid token the node closes after the deadline", async (t) => {
	const port = await start(t, await access({ admissionMs: 200 }));
	// Token of another peer: holder does not match, the peer is not admitted.
	const c = await dial(t, port, [await echoToken(server)]);
	await assert.rejects(invokeName(c, "echo", ["x"]), (e) => codeOf(e) === CODE.connectionLost);
});

test("access: the own outgoing connection stays open after the deadline, calls get 403 (8.10)", async (t) => {
	// The node dialed itself (e.g. to its relay); finding in 4b.6.
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: acceptOpts, rpc: { access: await access({ mode: "open" }) }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	const port = (node.address() as AddressInfo).port;
	const az = await createAuthorizer({ profile: "classic", node: client, roots: [root.rootId] });
	const own = await createAccess(az, { store: createTokenStore(), admissionMs: 200 });
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, service, { access: own });
	t.after(() => closeRpc(c));
	while (conns.length === 0) await new Promise((r) => setTimeout(r, 5));
	const back = conns[0]!;
	assert.ok(await describe(c)); // lifts the responder's send block (B7)
	await assert.rejects(invokeName(back, "echo", ["x"]), (e) => codeOf(e) === CODE.forbidden);
	await assert.rejects(invokeName(back, "echo", ["y"]), (e) => codeOf(e) === CODE.forbidden);
	await new Promise((r) => setTimeout(r, 100));
	assert.ok(await describe(c), "the own connection stays open");
});

test("access: open mode answers $describe without token but checks methods", async (t) => {
	const port = await start(t, await access({ mode: "open" }));
	const c = await dial(t, port, []);
	assert.ok(await describe(c));
	await assert.rejects(invokeName(c, "echo", ["x"]), (e) => codeOf(e) === CODE.forbidden);
});

test("access: revocation takes effect immediately", async (t) => {
	const a = await access();
	const port = await start(t, a);
	const tok = await echoToken();
	const c = await dial(t, port, [tok]);
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	revoke(a.authorizer, [(await inspectToken(tok.token, root.rootId)).blocks[0]!.revocationId]);
	await assert.rejects(invokeName(c, "echo", ["b"]), (e) => codeOf(e) === CODE.forbidden);
});

test("token store: upper bound evicts the oldest", async () => {
	const s = createTokenStore(undefined, 2);
	const toks = [await echoToken(), await echoToken(), await echoToken()];
	for (const b of toks) storePut(s, b);
	assert.equal(storeGet(s, tokenRef(toks[0]!.token)), undefined);
	assert.ok(storeGet(s, tokenRef(toks[2]!.token)));
});
