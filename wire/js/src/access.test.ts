import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, createTokenStore, storeGet, storePut, tokenRefsOf, type Access } from "./access.ts";
import { createAuthorizer, peerTokenCount, revoke, tokenRef, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createRoot, inspectToken, issueToken } from "./roots.ts";
import { closeRpc, CODE, createService, describe, invokeName, isCallError, presentTokens, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello, type AcceptOptions } from "./transport.ts";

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
	{ name: "geheim", id: 9, handler: () => "geheim" },
]);

async function access(o: { mode?: "closed" | "open"; dir?: string; admissionMs?: number } = {}): Promise<Access> {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
	return createAccess(az, { mode: o.mode, store: createTokenStore(o.dir), admissionMs: o.admissionMs ?? 2000 });
}

async function start(t: T, a: Access): Promise<number> {
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: acceptOpts, rpc: { access: a }, onConn: (c) => conns.push(c) });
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

test("Zugang: Token im HELLO, 403 ohne Recht, Speicher auf der Platte", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-tokens-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const a = await access({ dir });
	const port = await start(t, a);
	const tok = await echoToken();
	const c = await dial(t, port, [tok]);
	assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
	await assert.rejects(invokeName(c, "geheim"), (e) => codeOf(e) === CODE.forbidden);
	assert.ok(await describe(c));
	assert.deepEqual(readdirSync(dir), [toHex(tokenRef(tok.token))]);
	// Zweite Verbindung: Token aus dem Speicher, der Client liefert es nicht mehr aus.
	const c2 = await dial(t, port, [], [tokenRef(tok.token)]);
	assert.equal(await invokeName(c2, "echo", ["wieder"]), "wieder");
	// Mit der letzten Verbindung fallen die Tokens des Peers weg (8.5).
	closeRpc(c);
	closeRpc(c2);
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(peerTokenCount(a.authorizer, client), 0);
	// Neuer Speicher auf demselben Ordner kennt das Token.
	assert.ok(storeGet(createTokenStore(dir), tokenRef(tok.token)));
});

test("Zugang: geschlossener Modus stellt Aufrufe zurück, $present lässt zu", async (t) => {
	const port = await start(t, await access());
	const c = await dial(t, port, []);
	let done = false;
	const p = invokeName(c, "echo", ["später"]).finally(() => (done = true));
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(done, false, "vor der Zulassung keine Antwort");
	await presentTokens(c, [await echoToken()]);
	assert.equal(await p, "später");
});

test("Zugang: ohne gültiges Token schließt der Knoten nach der Frist", async (t) => {
	const port = await start(t, await access({ admissionMs: 200 }));
	// Token eines anderen Peers: Holder passt nicht, der Peer wird nicht zugelassen.
	const c = await dial(t, port, [await echoToken(server)]);
	await assert.rejects(invokeName(c, "echo", ["x"]), (e) => codeOf(e) === CODE.connectionLost);
});

test("Zugang: offener Modus beantwortet $describe ohne Token, prüft aber Methoden", async (t) => {
	const port = await start(t, await access({ mode: "open" }));
	const c = await dial(t, port, []);
	assert.ok(await describe(c));
	await assert.rejects(invokeName(c, "echo", ["x"]), (e) => codeOf(e) === CODE.forbidden);
});

test("Zugang: Widerruf wirkt sofort", async (t) => {
	const a = await access();
	const port = await start(t, a);
	const tok = await echoToken();
	const c = await dial(t, port, [tok]);
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	revoke(a.authorizer, [(await inspectToken(tok.token, root.rootId)).blocks[0]!.revocationId]);
	await assert.rejects(invokeName(c, "echo", ["b"]), (e) => codeOf(e) === CODE.forbidden);
});

test("Token-Speicher: Obergrenze verdrängt die ältesten", async () => {
	const s = createTokenStore(undefined, 2);
	const toks = [await echoToken(), await echoToken(), await echoToken()];
	for (const b of toks) storePut(s, b);
	assert.equal(storeGet(s, tokenRef(toks[0]!.token)), undefined);
	assert.ok(storeGet(s, tokenRef(toks[2]!.token)));
});
