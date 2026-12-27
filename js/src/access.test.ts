import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, createTokenStore, storeGet, storePut, tokenRefsOf, type Access } from "./access.ts";
import { createAuthorizer, peerTokenCount, revoke, tokenRef, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createRoot, inspectToken, issueToken } from "./roots.ts";
import { bufferedBytes, closeRpc, CODE, createService, describe, GOAWAY, goawayRpc, invoke, invokeName, openCalls, isCallError, openStream, presentTokens, serveRpc, streamCancel, streamCloseSend, streamResult, streamSend, type InviteHook, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { sendFrame } from "./outbox.ts";
import { bundleValue } from "./token.ts";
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

async function start(t: T, a: Access, conns: RpcConn[] = [], svc = service, invite?: InviteHook, tokens: TokenBundle[] = []): Promise<number> {
	const node = serveNode(svc, { accept: acceptOpts, rpc: { access: a, tokens, ...(invite ? { invite } : {}) }, onConn: (c) => conns.push(c) });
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

async function until(cond: () => boolean): Promise<void> {
	for (const end = Date.now() + 30_000; !cond(); ) {
		assert.ok(Date.now() < end, "not in time");
		await new Promise((r) => setTimeout(r, 5));
	}
}

test("access: $goaway loses no deferred call (6.6, 8.10)", async (t) => {
	const conns: RpcConn[] = [];
	let redeemed = (_: { value: Value; bundle: TokenBundle }) => {};
	const port = await start(t, await access(), conns, service, () => new Promise((r) => (redeemed = r)));
	// the own $goaway: the call did not run and may be repeated elsewhere
	const c = await dial(t, port, []);
	const refused = assert.rejects(invoke(c, 8, ["a"]), (e) => codeOf(e) === CODE.goingAway);
	await until(() => conns.length === 1 && openCalls(conns[0]!) === 1);
	await goawayRpc(conns[0]!, GOAWAY.duplicate);
	await refused;
	// the $goaway of the caller while its $invite runs: its call still runs
	const c2 = await dial(t, port, []);
	const invited = invoke(c2, METHOD.invite, []);
	const answer = invoke(c2, 8, ["b"]);
	await until(() => conns.length === 2 && openCalls(conns[1]!) === 2);
	const done = goawayRpc(c2, GOAWAY.duplicate);
	await until(() => conns[1]!.goawayRecv !== undefined);
	redeemed({ value: "welcome", bundle: await echoToken() });
	assert.deepEqual(await Promise.all([invited, answer]), ["welcome", "b"]);
	await done;
});

test("access: a stranger that goes away does not stay until the deadline (6.6, 8.10, DX20)", async (t) => {
	const conns: RpcConn[] = [];
	const port = await start(t, await access({ admissionMs: 5000 }), conns);
	const t0 = Date.now();
	for (let i = 1; i <= 6; i++) {
		const c = await dial(t, port, []);
		const refused = assert.rejects(invoke(c, 8, ["a"]), (e) => codeOf(e) === CODE.goingAway);
		await until(() => conns.length === i && openCalls(conns[i - 1]!) === 1);
		await goawayRpc(c, GOAWAY.end);
		await refused;
		await until(() => conns.every((s) => s.closed));
	}
	assert.ok(Date.now() - t0 < 4000, "all six before the first deadline");
});

test("access: $goaway while the tokens are fetched (6.6, 8.10, DX18)", async (t) => {
	const conns: RpcConn[] = [];
	const port = await start(t, await access({ admissionMs: 5000 }), conns);
	const token = await echoToken();
	const call: Frame = { type: "call", id: 1, method: 8, args: ["a"] };
	const goaway: Frame = { type: "notify", method: METHOD.goaway, args: [GOAWAY.duplicate] };
	/** The answer to call 1; a call of the node (`$token`) is answered with the frames of `onCall`. */
	const answer = async (first: Frame[], onCall: (id: number) => Frame[], refs = tokenRefsOf([token])): Promise<Frame> => {
		const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: refs });
		t.after(() => sc.socket.destroy());
		const say = (fs: Frame[]) => send(sc, encodeFrames(fs));
		say(first);
		const late = setTimeout(() => sc.socket.destroy(), 3000);
		t.after(() => clearTimeout(late));
		for (;;) {
			for (const f of decodeFrames(await recv(sc))) {
				if (f.type === "call") say(onCall(f.id));
				else if (f.type !== "notify" && f.type !== "pad" && f.id === 1) return f;
			}
		}
	};
	const away = (id: number): Frame => ({ type: "error", id, code: CODE.goingAway });
	const refused = away(1);
	// before the node has asked for the token, or just after: it will not be admitted, so its call need not wait for the deadline
	assert.deepEqual(await answer([call, goaway], (id) => [away(id)]), refused);
	assert.deepEqual(await answer([call], (id) => [goaway, away(id)]), refused);
	// the call comes after the $goaway, and a call of the node keeps the connection open
	void until(() => conns.length === 3).then(() => invoke(conns[2]!, 8, [])).catch(() => {});
	assert.deepEqual(await answer([{ type: "call", id: 3, method: METHOD.ping, args: [] }], () => [goaway, call], []), refused);
	// the token is on its way: the call runs
	assert.deepEqual(await answer([call], (id) => [goaway, { type: "done", id, result: bundleValue(token) }]), { type: "done", id: 1, result: "a" });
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

test("access: only who may be admitted sees the tokens of the node (8.7, 8.10, PLANUNG GZ14)", async (t) => {
	const own = (await issueToken(root, { holder: server, rights: ["payroll"], groups: ["zone:ch"], expires: EXP })) as TokenBundle;
	const ask = (c: RpcConn) => invoke(c, METHOD.token, c.sc.remoteHello!.tokenRefs);
	const shown = async (c: RpcConn) => assert.deepEqual(await ask(c), bundleValue(own));
	for (const mode of ["closed", "open"] as const) {
		const a = await access({ mode, admissionMs: 300 });
		const conns: RpcConn[] = [];
		const port = await start(t, a, conns, service, undefined, [own]);
		// a stranger: like any other call without admission, and also in the open mode nothing
		const stranger = await dial(t, port, []);
		assert.equal(stranger.sc.remoteHello!.tokenRefs.length, 1);
		await assert.rejects(ask(stranger), (e) => codeOf(e) === (mode === "open" ? CODE.forbidden : CODE.connectionLost));
		if (mode === "open") {
			// but the application may show one to it, e.g. before it calls back
			await presentTokens(conns[0]!, [own]);
			await shown(stranger);
		}
		const tok = await echoToken();
		const c = await dial(t, port, [tok]);
		await shown(c);
		// once its token is revoked it stays connected, but sees nothing any more
		revoke(a.authorizer, [(await inspectToken(tok.token, root.rootId)).blocks[0]!.revocationId]);
		await assert.rejects(ask(c), (e) => codeOf(e) === CODE.forbidden);
	}
	// what waits is answered as soon as the peer is admitted: with `$present`, or by an invitation
	const tok = await echoToken();
	const port = await start(t, await access(), [], service, async () => ({ value: "in", bundle: tok }), [own]);
	const late = await dial(t, port, []);
	const waiting = shown(late);
	await presentTokens(late, [tok]);
	await waiting;
	closeRpc(late);
	const invited = await dial(t, await start(t, await access(), [], service, async () => ({ value: "in", bundle: tok }), [own]), []);
	const before = shown(invited);
	assert.equal(await invoke(invited, METHOD.invite, []), "in");
	await before;
});

test("access: a node shows its tokens to whom it has dialed, admitted or not (8.7, PLANUNG GZ14)", async (t) => {
	const conns: RpcConn[] = [];
	const port = await start(t, await access({ mode: "open" }), conns);
	const az = await createAuthorizer({ profile: "classic", node: client, roots: [root.rootId] });
	const tok = await echoToken();
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf([tok]) });
	const c = serveRpc(sc, service, { access: createAccess(az, { store: createTokenStore() }), tokens: [tok] });
	t.after(() => closeRpc(c));
	assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
	assert.equal(peerTokenCount(az, server), 0);
	assert.deepEqual(await invoke(conns[0]!, METHOD.token, [tokenRef(tok.token)]), bundleValue(tok));
});

test("access: who dials sends its first message before it checks the tokens of the other side (PLANUNG TE1)", async (t) => {
	const tok = (await issueToken(root, { holder: server, rights: ["echo"], expires: EXP })) as TokenBundle;
	const port = await start(t, await access({ mode: "open" }), [], service, undefined, [tok]);
	const own = createAccess(await createAuthorizer({ profile: "classic", node: client, roots: [root.rootId] }), { mode: "open" });
	storePut(own.store, tok);
	let c: RpcConn | undefined;
	const sentAtCheck: number[] = [];
	const has = own.store.entries.has.bind(own.store.entries);
	own.store.entries.has = (k) => {
		sentAtCheck.push(c?.sentMessages ?? 0);
		return has(k);
	};
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	c = serveRpc(sc, service, { access: own });
	t.after(() => closeRpc(c!));
	sendFrame(c, { type: "pad", bytes: new Uint8Array(0) }); // as a pool does with the connection it keeps
	await c.helloTokens;
	assert.deepEqual(sentAtCheck, [1]);
	assert.equal(peerTokenCount(own.authorizer, server), 1);
});

test("access: the own tokens for a peer are chosen once for each accepted connection (PLANUNG TE2)", async (t) => {
	const tok = (await issueToken(root, { holder: server, rights: ["echo"], expires: EXP })) as TokenBundle;
	const asked: string[] = [];
	const tokensFor = (p: Uint8Array) => {
		asked.push(toHex(p));
		return [tok];
	};
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: acceptOpts, rpc: { access: await access({ mode: "open" }), tokensFor }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	const c = await dial(t, (node.address() as AddressInfo).port, []);
	assert.deepEqual(c.sc.remoteHello?.tokenRefs.map(toHex), [toHex(tokenRef(tok.token))]);
	assert.ok(await describe(c));
	assert.deepEqual([asked, [...conns[0]!.own.values()]], [[toHex(client)], [tok]]);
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

test("a peer that never answers $token keeps nobody waiting for its tokens (IN15)", async (t) => {
	const conns: RpcConn[] = [];
	const port = await start(t, await access({ mode: "open", admissionMs: 100 }), conns);
	const tok = await echoToken();
	const sc = await connectHello({ host: "127.0.0.1", port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf([tok]) });
	t.after(() => sc.socket.destroy());
	send(sc, encodeFrames([{ type: "pad", bytes: new Uint8Array(0) }]));
	for (const end = Date.now() + 3000; !conns[0]; await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() < end);
	const from = Date.now();
	await conns[0].helloTokens;
	assert.ok(Date.now() - from < 2000);
	assert.equal(conns[0].closed, false);
});
