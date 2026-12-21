import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, createTokenStore, tokenRefsOf } from "./access.ts";
import { createAuthorizer, type TokenBundle } from "./authorizer.ts";
import {
	audit,
	auditEntries,
	auditEntryFromValue,
	auditEntryValue,
	auditPseudonym,
	canonicalIp,
	createAuditLog,
	DAY_MS,
	pruneAudit,
	readAudit,
	startAuditTimer,
	truncateIp,
	type AuditLog,
} from "./audit.ts";
import { fromHex, toHex } from "./bytes.ts";
import { decodeSequence, decodeValue, encodeValue } from "./cbor.ts";
import { createIdentity } from "./identity.ts";
import { DEFAULT_LIMITS, serveNode } from "./limits.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createRoot, issueToken } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, notifyName, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello, send, type AcceptOptions } from "./transport.ts";

type Vectors = {
	logKey: string;
	pseudonyms: Array<{ peerId: string; pseudonym: string }>;
	ips: Array<{ input: string; canonical: string | null; truncated: string | null }>;
	entries: Array<{ time: number; kind: string; peer: string | null; ip: string | null; detail: string; cbor: string }>;
	log: { rate: number; steps: Array<Record<string, any>> };
};
const v: Vectors = JSON.parse(readFileSync(new URL("../../vectors/audit.json", import.meta.url), "utf8"));

test("Vektoren: Pseudonyme, IP-Adressen, Einträge", () => {
	const key = fromHex(v.logKey);
	for (const p of v.pseudonyms) assert.equal(toHex(auditPseudonym(key, fromHex(p.peerId))), p.pseudonym);
	for (const x of v.ips) {
		assert.equal(canonicalIp(x.input) ?? null, x.canonical, x.input);
		if (x.canonical) assert.equal(truncateIp(x.canonical), x.truncated, x.input);
	}
	for (const e of v.entries) {
		const entry = { time: e.time, kind: e.kind as "forbidden", peer: e.peer ? fromHex(e.peer) : null, ip: e.ip, detail: e.detail };
		assert.equal(toHex(encodeValue(auditEntryValue(entry))), e.cbor);
		assert.deepEqual(auditEntryFromValue(decodeValue(fromHex(e.cbor))), entry);
	}
	assert.equal(auditEntryFromValue([1, "unbekannt", null, null, ""]), undefined);
	assert.equal(auditEntryFromValue([1, "conn", new Uint8Array(15), null, ""]), undefined);
});

function runSteps(log: AuditLog, clock: { now: number }): void {
	for (const s of v.log.steps) {
		if (s.add) {
			clock.now = s.at;
			const r = audit(log, s.add.kind, { peer: s.add.peer ? fromHex(s.add.peer) : undefined, ip: s.add.ip ?? undefined, detail: s.add.detail }, s.at);
			assert.equal(r, s.expect, JSON.stringify(s.add));
		} else if (s.prune !== undefined) {
			clock.now = s.prune;
			pruneAudit(log, s.prune);
		} else assert.deepEqual(auditEntries(log).map((e) => toHex(encodeValue(auditEntryValue(e)))), s.entries);
	}
}

test("Vektoren: Ablauf mit Rate-Limit und Fristen", () => {
	const clock = { now: v.log.steps[0]!.at as number };
	runSteps(createAuditLog({ rate: v.log.rate, key: fromHex(v.logKey), now: () => clock.now }), clock);
});

test("auf der Platte: Tagesdateien, Kürzen, Löschen, log-key", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-audit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const clock = { now: v.log.steps[0]!.at as number };
	const log = createAuditLog({ dir, rate: v.log.rate, key: fromHex(v.logKey), now: () => clock.now });
	const t0 = clock.now;
	// die ersten sieben Schritte (bis vor das erste Anzeigen)
	for (const s of v.log.steps.slice(0, 7)) audit(log, s.add.kind, { peer: s.add.peer ? fromHex(s.add.peer) : undefined, ip: s.add.ip ?? undefined, detail: s.add.detail }, s.at);
	assert.deepEqual(readdirSync(dir).sort(), ["2027-01-01", "keys"]);
	const onDisk = () => decodeSequence(readFileSync(join(dir, "2027-01-01"))).map((x) => toHex(encodeValue(x)));
	assert.deepEqual(onDisk(), v.log.steps[7]!.entries);
	// Die Datei geht über den Tag hinaus: Kürzen, sobald Einträge älter als 7 Tage sind.
	pruneAudit(log, t0 + 7 * DAY_MS + 25);
	assert.deepEqual(onDisk(), v.log.steps[11]!.entries);
	// log-key überlebt einen Neustart
	const again = createAuditLog({ dir, now: () => t0 + 8 * DAY_MS });
	assert.deepEqual(again.keys.map((k) => toHex(k.key)), [v.logKey]);
	// Nach mehr als 30 Tagen: Einträge weg, Tagesdatei gelöscht; der nächste Eintrag bekommt einen neuen Schlüssel.
	pruneAudit(again, t0 + 31 * DAY_MS + 1);
	assert.deepEqual(readdirSync(dir).sort(), ["keys"]);
	audit(again, "forbidden", { peer: new Uint8Array(34), detail: "echo" }, t0 + 31 * DAY_MS + 2);
	assert.equal(again.keys.length, 2);
	assert.notEqual(toHex(again.keys[1]!.key), v.logKey);
	// Der alte Schlüssel bleibt, bis die Einträge seines Zeitraums weg sind (30 Tage nach seinem Ende).
	pruneAudit(again, t0 + 31 * DAY_MS + 2 + 30 * DAY_MS + 1);
	assert.equal(again.keys.length, 1);
	// Kaputtes Ende (Abbruch beim Schreiben): beim Aufräumen abgeschnitten, auch am selben Tag,
	// damit spätere Einträge lesbar bleiben. Eine Datei ohne lesbaren Eintrag wird gelöscht.
	const t1 = Date.parse("2027-04-01T00:00:00Z");
	const ok = encodeValue(auditEntryValue({ time: t1 + 1, kind: "forbidden", peer: null, ip: null, detail: "echo" }));
	writeFileSync(join(dir, "2027-04-01"), Buffer.concat([ok, new Uint8Array([0x85, 0xff])]));
	writeFileSync(join(dir, "2027-04-02"), new Uint8Array([0x85, 0xff]));
	pruneAudit(again, t1 + DAY_MS + 3_600_000);
	assert.deepEqual(new Uint8Array(readFileSync(join(dir, "2027-04-01"))), ok);
	assert.ok(!readdirSync(dir).includes("2027-04-02"));
});

test("Fristen ohne neue Einträge: Timer räumt nach 24 h auf (14.3)", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-audit-timer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let now = Date.parse("2027-01-01T00:00:00Z");
	t.mock.timers.enable({ apis: ["setInterval"] });
	const log = createAuditLog({ dir, now: () => now });
	const stop = startAuditTimer(log);
	audit(log, "forbidden", { ip: "192.0.2.1", detail: "echo" }, now);
	now += 8 * DAY_MS;
	t.mock.timers.tick(3_600_000);
	assert.equal(readAudit(log)[0]!.ip, "192.0.2.0/24", "IP nach 7 Tagen gekürzt");
	stop();
});

// ---- Einträge aus echten Verbindungen ----

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const client = createIdentity(seed(1), "classic").peerId;
const server = createIdentity(seed(2), "classic").peerId;
const root = createRoot(seed(7), "classic");
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: server };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
const service = createService([
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{ name: "geheim", id: 9, handler: () => "geheim" },
	{ name: "hinweis", id: 10, kind: 4, handler: () => null },
]);

async function start(t: T, log: AuditLog, limits = DEFAULT_LIMITS): Promise<number> {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: acceptOpts, limits, rpc: { access: createAccess(az, { store: createTokenStore(), admissionMs: 1000 }), audit: log }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	return (node.address() as AddressInfo).port;
}

async function dial(t: T, port: number, tokens: TokenBundle[], cfg = clientCfg): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port }, cfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, service, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("Einträge: 403, NOTIFY, ungültiges Token, Frist, abgewiesene Verbindung", async (t) => {
	const log = createAuditLog();
	const port = await start(t, log, { ...DEFAULT_LIMITS, handshakeRate: 2 });
	const tok = (await issueToken(root, { holder: client, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) })) as TokenBundle;
	const foreign = (await issueToken(createRoot(seed(9), "classic"), { holder: client, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) })) as TokenBundle;
	// Drei Handshakes direkt hintereinander, damit der dritte sicher in dieselbe Sekunde fällt
	// (Rate pro IP), auch wenn die ganze Suite parallel läuft.
	const c = await dial(t, port, [tok, foreign]);
	// anderer Peer ohne Token: Frist 300 ms, dann zu
	await dial(t, port, [], { ...clientCfg, seed: seed(3) });
	const s = connect(port, "127.0.0.1");
	s.on("error", () => {});
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	await assert.rejects(invokeName(c, "geheim"), (e) => isCallError(e) && e.callCode === CODE.forbidden);
	await notifyName(c, "hinweis");
	await wait(1300); // Frist 1 s für den Peer ohne Token (unter Last braucht das Laden der Tokens Zeit)
	s.destroy();
	const got = auditEntries(log).map((e) => [e.kind, e.peer && toHex(e.peer), e.ip, e.detail]);
	const key = log.keys.at(-1)!.key;
	const pseudo = toHex(auditPseudonym(key, client));
	assert.deepEqual(
		got.sort(),
		[
			["forbidden", pseudo, null, "geheim"],
			["forbidden", pseudo, null, "hinweis"],
			["token", pseudo, null, "root"],
			["rejected", toHex(auditPseudonym(key, createIdentity(seed(3), "classic").peerId)), "127.0.0.1", "admission"],
			["rejected", null, "127.0.0.1", "rate"],
		].sort(),
	);
	// Klartext der Peer-ID steht nirgends im Log.
	assert.ok(!auditEntries(log).some((e) => e.peer && toHex(e.peer).includes(toHex(client).slice(4, 20))));
});

test("Einträge: Verbindungsfehler (Länge 0 und kaputter Frame)", async (t) => {
	const log = createAuditLog();
	const port = await start(t, log);
	const tok = (await issueToken(root, { holder: client, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) })) as TokenBundle;
	const c = await dial(t, port, [tok]);
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	c.sc.socket.write(new Uint8Array([0, 0])); // Länge 0 (5.1)
	await wait(200);
	const c2 = await dial(t, port, [tok]);
	assert.equal(await invokeName(c2, "echo", ["b"]), "b");
	send(c2.sc, new Uint8Array([0xff])); // kein gültiger Frame
	await wait(200);
	const got = auditEntries(log).map((e) => [e.kind, e.ip, e.detail]);
	assert.deepEqual(got, [
		["conn", "127.0.0.1", "transport"],
		["conn", "127.0.0.1", "protocol"],
	]);
});
