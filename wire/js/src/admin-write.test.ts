import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { adminMethods, adminWriteMethods, createAdmin, trackConn } from "./admin.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { nodeFromConfig } from "./node.ts";
import { createRoot, inspectToken, issueToken, rootIdText, signRevocation, tokenText, type Grant } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const root9 = createRoot(seed(9), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
const peerOf = (s: number) => createIdentity(seed(s), "classic").peerId;

async function token(holder: number, g: Omit<Grant, "holder" | "expires">, r = root): Promise<TokenBundle> {
	return await issueToken(r, { holder: peerOf(holder), ...g, expires: EXP });
}

/** Zeitgrenze der Auswertung hoch: unter der Last der ganzen Suite reichen 5 ms nicht immer (Befund). */
function nodeDir(t: T, json: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-adminw-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }, null, "\t"));
	return dir;
}

async function start(t: T, dir: string) {
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const service = createService([
		{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
		{ name: "kontakte.put", id: 9, handler: () => null },
		...adminMethods(admin),
		...adminWriteMethods(n),
	]);
	const conns: RpcConn[] = [];
	const server = serveNode(service, {
		accept: { handshake: n.handshake, failureDelayMs: 0 },
		rpc: n.rpc,
		limits: n.limits,
		onConn: (c) => {
			conns.push(c);
			trackConn(admin, c, "ein");
		},
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const stop = () => {
		for (const c of conns) closeRpc(c);
		server.close();
	};
	t.after(stop);
	return { port: (server.address() as AddressInfo).port, peerId: n.identity.peerId, service, n, stop };
}

async function dial(t: T, s: Awaited<ReturnType<typeof start>>, tokens: TokenBundle[], clientSeed: number): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port: s.port }, { profile: "classic", appKey: "test", seed: seed(clientSeed), remote: s.peerId }, { features: 0n, manifestHash: s.service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, s.service, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

/** Ergebnis-Code eines Aufrufs: 0 = erlaubt. */
async function code(c: RpcConn, m: string, args: Value[]): Promise<number> {
	return invokeName(c, m, args).then(
		() => 0,
		(e) => codeOf(e) ?? -1,
	);
}

const PROTECTED = ["admin.roots.ls", "admin.roots.add", "admin.roots.remove", "admin.config.set"];

test("Übernahme-Schutz: ohne adminRemote sind roots.* und config.set über das Netz zu", async (t) => {
	const s = await start(t, nodeDir(t, {}));
	const exact = await dial(t, s, [await token(1, { rights: [...PROTECTED, "admin.groups.ls"] })], 1);
	for (const m of PROTECTED) assert.equal(await code(exact, m, []), CODE.forbidden, m);
	assert.equal(await code(exact, "admin.groups.ls", []), 0);
	const prefix = await dial(t, s, [await token(3, { prefixes: ["admin."] })], 3);
	for (const m of PROTECTED) assert.equal(await code(prefix, m, []), CODE.forbidden, m);
	for (const m of ["admin.groups.ls", "admin.tokens.ls", "admin.config.get"]) assert.equal(await code(prefix, m, []), 0, m);
});

test("Übernahme-Schutz mit adminRemote: nur right(\"…\") einzeln, kein Präfix, keine Gruppe", async (t) => {
	const dir = nodeDir(t, { adminRemote: true });
	writeFileSync(join(dir, "access.datalog"), 'group_prefix("admins", "admin.");\n');
	const json = JSON.parse(readFileSync(join(dir, "node.json"), "utf8"));
	writeFileSync(join(dir, "node.json"), JSON.stringify({ ...json, access: "access.datalog" }));
	const s = await start(t, dir);
	const exact = await dial(t, s, [await token(1, { rights: ["admin.roots.ls"] })], 1);
	assert.equal(await code(exact, "admin.roots.ls", []), 0);
	assert.equal(await code(exact, "admin.roots.add", [root9.rootId]), CODE.forbidden, "nur die genannte Methode");
	const prefix = await dial(t, s, [await token(3, { prefixes: ["admin."] })], 3);
	assert.equal(await code(prefix, "admin.roots.ls", []), CODE.forbidden);
	const group = await dial(t, s, [await token(4, { groups: ["admins"] })], 4);
	assert.equal(await code(group, "admin.roots.ls", []), CODE.forbidden);
	assert.equal(await code(group, "admin.groups.ls", []), 0, "Gruppe genügt für den Rest");
});

test("Änderungen wirken sofort und bleiben nach dem Neustart", async (t) => {
	const dir = nodeDir(t, { adminRemote: true });
	const s = await start(t, dir);
	const admin = await dial(t, s, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.add", "admin.roots.ls", "admin.roots.remove", "admin.config.set"] })], 1);

	// Gruppe: ein Token mit group("ops") bekommt sofort kontakte.put
	const member = await dial(t, s, [await token(3, { groups: ["ops"] })], 3);
	assert.equal(await code(member, "kontakte.put", []), CODE.forbidden);
	assert.equal(await invokeName(admin, "admin.groups.set", ["ops", ["echo"], ["kontakte."]]), null);
	assert.equal(await code(member, "kontakte.put", []), 0);
	assert.deepEqual(await invokeName(admin, "admin.groups.ls", []), [["ops", ["echo"], ["kontakte."]]]);
	assert.equal(await code(admin, "admin.groups.set", ["ops", [], []]), CODE.badRequest);
	assert.equal(await code(admin, "admin.groups.set", ["o\"ps", ["echo"], []]), CODE.badRequest);

	// Root 9: Token davon gilt nach roots.add (vorher wäre der Peer im geschlossenen Modus
	// gar nicht zugelassen) und nach roots.remove sofort nicht mehr
	const nine = await token(4, { rights: ["echo"] }, root9);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId]), null);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId]), null, "zweimal ist dasselbe");
	assert.deepEqual(await invokeName(admin, "admin.roots.ls", []), [root.rootId, root9.rootId]);
	const c9b = await dial(t, s, [nine], 4);
	assert.equal(await code(c9b, "echo", ["y"]), 0);
	assert.equal(await invokeName(admin, "admin.roots.remove", [root9.rootId]), null);
	assert.equal(await code(c9b, "echo", ["z"]), CODE.forbidden);
	assert.equal(await code(admin, "admin.roots.remove", [root9.rootId]), CODE.notFound);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId]), null);

	// Eigenes Token: nur mit der Peer-ID des Knotens als Holder
	const own = await issueToken(root, { holder: s.peerId, rights: ["echo"], expires: EXP });
	assert.deepEqual(await invokeName(admin, "admin.tokens.put", [tokenText(own)]), tokenRef(own.token));
	assert.equal(await code(admin, "admin.tokens.put", [tokenText(await issueToken(root, { holder: peerOf(1), rights: ["echo"], expires: EXP }))]), CODE.badRequest);
	assert.equal(await code(admin, "admin.tokens.put", ["kaputt"]), CODE.badRequest);
	assert.deepEqual(await invokeName(admin, "admin.tokens.ls", []), [tokenRef(own.token)]);

	// Widerruf: das Token von Peer 3 ist sofort weg
	const victim = await token(5, { rights: ["echo"] });
	const cv = await dial(t, s, [victim], 5);
	assert.equal(await code(cv, "echo", ["a"]), 0);
	const id = (await inspectToken(victim.token, root.rootId)).blocks[0]!.revocationId;
	const entry = signRevocation(root, 1, id, 0);
	assert.equal(await invokeName(admin, "admin.revocations.put", [entry]), null);
	assert.equal(await invokeName(admin, "admin.revocations.put", [entry]), null, "bekannt ist kein Fehler");
	assert.equal(await code(cv, "echo", ["b"]), CODE.forbidden);
	assert.equal(await code(admin, "admin.revocations.put", [new Uint8Array([1, 2, 3])]), CODE.badRequest);

	// Konfiguration: nur erlaubte Schlüssel, Prüfung nach 11.4
	assert.equal(await invokeName(admin, "admin.config.set", [{ limits: { admissionS: 2 }, mode: "closed" }]), null);
	assert.equal(await code(admin, "admin.config.set", [{ limits: { admissionS: 99 } }]), CODE.badRequest);
	assert.equal(await code(admin, "admin.config.set", [{ seed: "anders.seed" }]), CODE.badRequest);
	const cfg = (await invokeName(admin, "admin.config.get", [])) as { [k: string]: Value };
	assert.equal((cfg.limits as { [k: string]: Value }).admissionS, 2);
	assert.equal((cfg.limits as { [k: string]: Value }).connections, 1024, "mit Standardwerten");
	assert.deepEqual(cfg.roots, [rootIdText(root.rootId), rootIdText(root9.rootId)]);
	assert.equal(cfg.access, "access.datalog");
	assert.equal(cfg.adminRemote, true);

	// Neustart: alles noch da
	s.stop();
	const again = await start(t, dir);
	const a2 = await dial(t, again, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.ls"] })], 1);
	assert.deepEqual(await invokeName(a2, "admin.groups.ls", []), [["ops", ["echo"], ["kontakte."]]]);
	assert.deepEqual(await invokeName(a2, "admin.roots.ls", []), [root.rootId, root9.rootId]);
	assert.deepEqual(await invokeName(a2, "admin.tokens.ls", []), [tokenRef(own.token)]);
	assert.deepEqual(again.n.rpc.tokens!.map((b) => [...b.token]), [[...own.token]], "eigene Tokens gehen in die Aufrufschicht");
	assert.equal(((await invokeName(a2, "admin.config.get", [])) as { limits: { admissionS: number } }).limits.admissionS, 2);
	// Widerruf bleibt: das Token lässt den Peer nicht mehr zu, nach admissionS (2 s) ist die Verbindung zu
	assert.equal(await code(await dial(t, again, [victim], 5), "echo", ["c"]), CODE.connectionLost, "Widerruf bleibt");
	assert.equal(await code(await dial(t, again, [await token(3, { groups: ["ops"] })], 3), "kontakte.put", []), 0);
	assert.ok(existsSync(join(dir, "held")));
	assert.equal(await invokeName(a2, "admin.tokens.remove", [tokenRef(own.token)]), null);
	assert.deepEqual(await invokeName(a2, "admin.tokens.ls", []), []);
	assert.equal(await invokeName(a2, "admin.groups.remove", ["ops"]), null);
	assert.equal(readFileSync(join(dir, "access.datalog"), "utf8"), "");
});
