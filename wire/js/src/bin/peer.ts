/**
 * Test-Peer für die Interop-Tests (interop/run.ts), gleiche Argumente und gleicher Ablauf
 * wie go/cmd/peer (auch `--tokens n` und `--measure`).
 *
 * Zugang (PLANUNG 3.4): Der Server mit `--root <hex>` läuft im geschlossenen Modus mit
 * diesem Root (Frist `--admission-ms`, Standard 10 000). Der Client mit `--token <hex>`
 * prüft den Zugang: ohne Token geschlossen, mit Token im HELLO echo erlaubt und callback 403,
 * mit `$present` nachgereicht. Ausgabe "ok access".
 *
 * Widerruf (PLANUNG 3.5): Der Server mit `--root` fragt Widerrufe alle `--poll-ms` ab
 * (Standard 15 min). Der Client mit `--token`, `--root` und `--revocation <eintrag>` ruft
 * echo auf, legt dann den Eintrag in seinen Speicher und wartet, bis der Server echo
 * ablehnt. Ausgabe "ok revoked".
 *
 * Audit-Log (PLANUNG 3.6): Der Server mit `--audit <ordner>` schreibt sein Audit-Log dorthin.
 *
 * Abnahme Phase 3 (PLANUNG 5.3): Der Server mit `--access <datalog>` nimmt diese lokalen
 * Gruppenrechte und bietet zusätzlich `kontakte.put` (30) und `lb.addrs` (31) an. Der Client
 * mit `--token` und `--example` prüft das Beispiel aus SPEC 8.9 ("ok example"), mit
 * `--measure` nur echo("hi") kalt und warm mit dem Token im HELLO ("ok token"). Mit
 * `--closed` (mit oder ohne `--token`) erwartet er, dass der Server ihm kein Manifest gibt
 * und die Verbindung schließt ("ok closed <ms>").
 *
 * Knoten aus node.json (PLANUNG 3b.0): Der Server mit `--config` nimmt Roots, Modus,
 * `access.datalog`, Grenzen und die Speicher neben der Datei (`nodeFromConfig`); hat die
 * Konfiguration lokale Gruppenrechte, bietet er auch `kontakte.put` und `lb.addrs` an.
 *
 * Admin-API (PLANUNG 3b.1): Der Server mit `--config` bietet `admin.status`, `admin.peers`
 * und `admin.log` an. Der Client mit `--token` und `--admin` ruft alle drei auf und gibt
 * eine Zeile aus, die in allen Sprachen gleich sein muss ("ok admin …").
 *
 * Admin-API schreiben (PLANUNG 3b.2): Der Server mit `--config` bietet auch die schreibenden
 * Methoden an. Der Client mit `--token` und `--admin-write` ruft einen festen Ablauf auf
 * (roots.ls, config.set, groups.set, groups.ls, config.get, tokens.ls, revocations.put) und
 * gibt nur Codes und Zahlen aus ("ok write …"), gleich in allen Sprachen.
 *
 * Lokaler Transport (PLANUNG 3b.3): Der Server mit `--config` lauscht zusätzlich auf der
 * Named Pipe bzw. dem Unix-Socket (`--local <Pfad>`, sonst die Standardadresse); dort ist
 * jeder Aufruf ohne Token erlaubt. Der Client mit `--local <Pfad>`, `--remote` und `--root`
 * fügt den Root lokal hinzu, entfernt ihn wieder und gibt eine Zeile aus, die in allen
 * Sprachen gleich sein muss ("ok local …"); dazu (3b.4) die ersten 8 Byte des SHA-256 von
 * `$describe` und die Antwort auf `admin.config.set` mit einem unbekannten Schlüssel.
 *
 * Adressen finden (PLANUNG 4.5): Der Server veröffentlicht `--announce <ma,…>` (mit
 * `--announce-self` die Adresse, an die er gebunden ist; nur für Tests, meist Loopback). Mit
 * `--join <host:port> --join-remote <peer-id>` verbindet er sich vor der Zeile „listening“ mit
 * diesem Knoten und fragt dort einmal `$lookup` (danach darf der andere auf der Verbindung
 * senden, SPEC 4). Der Client mit `--find <peer-id>` fragt den Knoten aus `--connect` nach
 * dem Record, filtert die Adressen wie für fremde Records (mit `--dial-loopback` bleibt
 * Loopback, nur für Tests), wählt sie und ruft echo auf. Ausgabe
 * „ok find addrs=<n> dialable=<m>“, gleich in allen Sprachen.
 *
 * pkarr (PLANUNG 4.7): Der Server mit `--pkarr <relay-url>` (oder `pkarr` in node.json)
 * veröffentlicht vor der Zeile „listening“ die Adressen seines Records (` pkarr=<n>` am
 * Ende der Zeile). Der Client mit `--pkarr-find <peer-id> --pkarr-relay <url>` holt und
 * öffnet den Eintrag, wählt und ruft echo auf.
 */
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { equalBytes, fromHex } from "../bytes.ts";
import { configSummary, listenHostPort, loadNodeConfig, parseAccess, type LoadedNode } from "../config.ts";
import { encodeValue, type Value } from "../cbor.ts";
import { EMPTY_MANIFEST_HASH, HASH_SIZE } from "../hello.ts";
import { createIdentity, parsePeerIdText, peerIdText, type Profile } from "../identity.ts";
import { serveNode } from "../limits.ts";
import { callError, closeRpc, CODE, createService, describe, invoke, invokeName, isCallError, openStreamName, remoteManifest, sameValue, sentStats, serveRpc, streamRecv, streamResult, type RpcConn } from "../rpc.ts";
import { connectHello, type Address } from "../transport.ts";
import { configLocalPath, serveLocal } from "../local.ts";
import { createAccess, tokenRefsOf } from "../access.ts";
import { createAuthorizer, type TokenBundle } from "../authorizer.ts";
import { parseTokenText } from "../roots.ts";
import { presentTokens } from "../rpc.ts";
import { addRevocation, createRevocationStore } from "../revocations.ts";
import { createAuditLog } from "../audit.ts";
import { nodeFromConfig } from "../node.ts";
import { adminMethods, adminWriteMethods, createAdmin, trackConn } from "../admin.ts";
import { adminPrivacyMethods } from "../privacy.ts";
import { source } from "../api.ts";
import { phase2Client, phase2Methods } from "./phase2.ts";
import { createAddressBook } from "../addrrecord.ts";
import { createLookup, dialableForeignAddrs, setAnnounce, takeLookupResult } from "../lookup.ts";
import { connectAddrs, parseMultiaddr } from "../multiaddr.ts";
import { findMdns, localIps, netKey, serveMdns } from "../mdns.ts";
import { createPkarr, fetchPkarr, openPkarr, PKARR_REPUBLISH_MS, publishPkarr } from "../pkarr.ts";
import { lookupPeer } from "../rpc.ts";

const { values: a } = parseArgs({
	options: {
		listen: { type: "string" },
		connect: { type: "string" },
		local: { type: "string" },
		remote: { type: "string" },
		seed: { type: "string" },
		"app-key": { type: "string", default: "interop" },
		profile: { type: "string", default: "pq" },
		level: { type: "string" },
		tokens: { type: "string", default: "1" },
		measure: { type: "boolean", default: false },
		phase2: { type: "boolean", default: false },
		his: { type: "string" },
		config: { type: "string" },
		check: { type: "boolean", default: false },
		root: { type: "string" },
		"admission-ms": { type: "string", default: "10000" },
		token: { type: "string" },
		"poll-ms": { type: "string", default: "900000" },
		audit: { type: "string" },
		access: { type: "string" },
		example: { type: "boolean", default: false },
		closed: { type: "boolean", default: false },
		admin: { type: "boolean", default: false },
		"admin-write": { type: "boolean", default: false },
		revocation: { type: "string" },
		announce: { type: "string" },
		"announce-self": { type: "boolean", default: false },
		join: { type: "string" },
		"join-remote": { type: "string" },
		find: { type: "string" },
		"dial-loopback": { type: "boolean", default: false },
		mdns: { type: "string" },
		"mdns-find": { type: "string" },
		"mdns-at": { type: "string" },
		pkarr: { type: "string" },
		"pkarr-find": { type: "string" },
		"pkarr-relay": { type: "string" },
	},
});

function fail(msg: string): never {
	console.error(msg);
	process.exit(1);
}

function hostPort(s: string): { host: string; port: number } {
	const i = s.lastIndexOf(":");
	return { host: s.slice(0, i).replace(/^\[(.*)\]$/, "$1"), port: Number(s.slice(i + 1)) };
}

// --config node.json (PLANUNG 3.2): Seed, appKey, Profil und Adresse aus der Datei; ungültig = Exit 2.
let node: LoadedNode | undefined;
if (a.config) {
	node = await loadNodeConfig(a.config).catch((e: Error) => {
		console.error(e.message);
		process.exit(2);
	});
	if (a.check) {
		console.log(configSummary(node));
		process.exit(0);
	}
}
/** `--token`: hex (nur das Token) oder die Textform `alt1…` mit Siegel und Schlüssel (11.2). */
function tokenArg(t: string): TokenBundle {
	return /^alt1/i.test(t.trim()) ? parseTokenText(t) : { token: fromHex(t) };
}

// --connect auch als Multiaddr /ip4|ip6|dns…/…/tcp/… (SPEC 2)
if (a.connect?.startsWith("/")) {
	try {
		parseMultiaddr(a.connect);
	} catch (e) {
		fail(`--connect: ${(e as Error).message}`);
	}
	const { host, port } = listenHostPort(a.connect);
	a.connect = `${host.includes(":") ? `[${host}]` : host}:${port}`;
}
const seed = node?.seed ?? fromHex(a.seed ?? "");
if (seed.length !== 32) fail("Seed fehlt oder ungültig");
const profile = (node?.config.profile ?? a.profile) as Profile;
const cfg = { profile, appKey: node?.config.appKey ?? a["app-key"]!, seed };
const listenAt = a.listen ?? (node?.config.listen[0] ? listenHostPort(node.config.listen[0]) : undefined);
// Stufe aus node.json (11.4), außer --level steht ausdrücklich da
const level = Number(a.level ?? node?.config.metadata ?? 0);
const hello = { features: BigInt(level), tokenRefs: Array.from({ length: Number(a.tokens) }, () => new Uint8Array(HASH_SIZE).fill(1)) };

// Knoten aus node.json (3b.0) mit Admin-API (3b.1), nur beim Server
const fromConfig = node && listenAt ? await nodeFromConfig(node) : undefined;
const admin = fromConfig ? createAdmin({ peerId: fromConfig.identity.peerId, profile, level, audit: fromConfig.rpc.audit }) : undefined;

/** Zahl gleichzeitiger Aufrufe im Client (unter der Grenze von 64). */
const BURST = 50;

// echo (8) gibt das Argument zurück; callback (9) ruft echo beim Aufrufer auf.
const service = createService([
	{
		name: "echo",
		id: 8,
		describe: { desc: "gibt das Argument zurück" },
		handler: (c) => {
			if (c.args.length !== 1) throw callError(CODE.badRequest, "ein Argument");
			return c.args[0]!;
		},
	},
	{ name: "callback", id: 9, handler: (c, signal) => invokeName(c.conn, "echo", c.args, signal) },
	...phase2Methods(),
	// Beispiel aus SPEC 8.9, nur beim Server mit --access oder Gruppenrechten in node.json
	// (sonst bleibt das Manifest gleich)
	...(a.access !== undefined || (node?.access.length ?? 0) > 0
		? [
				{ name: "kontakte.put", id: 30, handler: () => null },
				{ name: "lb.addrs", id: 31, handler: () => [] },
			]
		: []),
	...(admin ? adminMethods(admin) : []),
	...(fromConfig ? adminWriteMethods(fromConfig) : []),
	...(fromConfig && admin ? adminPrivacyMethods(fromConfig, admin) : []),
]);

if (listenAt) {
	const id = createIdentity(seed, profile);
	const local = a.access !== undefined ? parseAccess(a.access) : [];
	const access = a.root ? createAccess(await createAuthorizer({ profile, node: id.peerId, roots: [fromHex(a.root)], access: local }), { admissionMs: Number(a["admission-ms"]) }) : undefined;
	const revocations = a.root ? createRevocationStore([{ rootId: fromHex(a.root) }], { pollMs: Number(a["poll-ms"]) }) : undefined;
	const lookup = fromConfig?.lookup ?? createLookup(id, createAddressBook(), []);
	if (a.announce !== undefined) setAnnounce(lookup, a.announce.split(",").filter((x) => x).map(parseMultiaddr));
	const rpc = fromConfig?.rpc ?? { access, revocations, audit: a.audit ? createAuditLog({ dir: a.audit }) : undefined, lookup };
	const onConn = admin ? (c: RpcConn) => trackConn(admin, c, "ein") : undefined;
	const nodeCfg = { accept: { handshake: cfg }, hello, rpc, limits: fromConfig?.limits, onConn };
	if (fromConfig) {
		let path: string | undefined;
		try {
			path = a.local ?? configLocalPath(node!.config.local, id.peerId, dirname(a.config!));
		} catch (e) {
			fail((e as Error).message);
		}
		if (path) await serveLocal(service, nodeCfg, path).catch((e: Error) => fail(`lokaler Transport ${path}: ${e.message}`));
	}
	const server = serveNode(service, nodeCfg);
	const { host, port } = typeof listenAt === "string" ? hostPort(listenAt) : listenAt;
	server.listen(port, host, async () => {
		const addr = server.address() as AddressInfo;
		if (a["announce-self"]) setAnnounce(lookup, [parseMultiaddr(`/${addr.family === "IPv6" ? "ip6" : "ip4"}/${addr.address}/tcp/${addr.port}`)]);
		if (a.join) {
			// Beim anderen Knoten anmelden: Verbindung offen lassen, einmal $lookup (SPEC 4)
			const sc = await connectHello(hostPort(a.join), { ...cfg, remote: parsePeerIdText(a["join-remote"] ?? "") }, { ...hello, manifestHash: service.manifestHash }).catch((e: Error) => fail(`join: ${e.message}`));
			const j = serveRpc(sc, service, rpc);
			await lookupPeer(j, sc.remotePeerId!).catch((e: Error) => fail(`join: ${e.message}`));
		}
		// mDNS (4.6): nur mit --mdns (Multicast mit „multicast“, sonst Unicast an host:port zum
		// Testen); in node.json abschaltbar mit "mdns": false
		let mdnsAt = "";
		if (a.mdns && (node?.config.mdns ?? true)) {
			const r = await serveMdns({ kNet: netKey(cfg.appKey), peer: id.peerId, tcpPort: addr.port, ips: () => localIps(addr.address), bind: a.mdns === "multicast" ? undefined : hostPort(a.mdns) }).catch((e: Error) => fail(`mDNS: ${e.message}`));
			mdnsAt = ` mdns=${r.port}`;
		}
		// pkarr (4.7): nur mit --pkarr <relay> oder "pkarr" in node.json; veröffentlicht die
		// Adressen des eigenen Records, danach alle 45 min neu
		const relays = a.pkarr ? [a.pkarr] : (node?.config.pkarr ?? []);
		let pkarrAt = "";
		if (relays.length > 0) {
			const publish = () => {
				const payload = createPkarr(id, netKey(cfg.appKey), lookup.announce, Date.now() * 1000, crypto.getRandomValues(new Uint8Array(12)));
				return Promise.all(relays.map((r) => publishPkarr(r, id.peerId, payload)));
			};
			await publish().catch((e: Error) => fail(`pkarr: ${e.message}`));
			setInterval(() => publish().catch(() => {}), PKARR_REPUBLISH_MS).unref();
			pkarrAt = ` pkarr=${relays.length}`;
		}
		console.log(`listening ${addr.address}:${addr.port} ${peerIdText(id.peerId)}${mdnsAt}${pkarrAt}`);
	});
} else if (a["pkarr-find"]) {
	console.log(await pkarrClient(parsePeerIdText(a["pkarr-find"]), a["pkarr-relay"] ?? fail("--pkarr-relay fehlt"), a["dial-loopback"]!));
	process.exit(0);
} else if (a["mdns-find"]) {
	console.log(await mdnsClient(parsePeerIdText(a["mdns-find"]), a["mdns-at"] ? hostPort(a["mdns-at"]) : undefined));
	process.exit(0);
} else if (a.local) {
	const remote = parsePeerIdText(a.remote ?? "");
	console.log(await localClient({ path: a.local }, { ...cfg, remote }, fromHex(a.root ?? "")));
	process.exit(0);
} else if (a.connect) {
	const remote = parsePeerIdText(a.remote ?? "");
	if (a.find) {
		console.log(await findClient(hostPort(a.connect), { ...cfg, remote }, parsePeerIdText(a.find), a["dial-loopback"]!));
		process.exit(0);
	}
	if (a.closed) {
		const ms = await closedClient(hostPort(a.connect), { ...cfg, remote }, a.token ? [tokenArg(a.token)] : []);
		console.log(`ok closed ${ms}`);
		process.exit(0);
	}
	if (a.token && a["admin-write"]) {
		console.log(await adminWriteClient(hostPort(a.connect), { ...cfg, remote }, tokenArg(a.token)));
		process.exit(0);
	}
	if (a.token && a.admin) {
		console.log(await adminClient(hostPort(a.connect), { ...cfg, remote }, tokenArg(a.token)));
		process.exit(0);
	}
	if (a.token && a.example) {
		await exampleClient(hostPort(a.connect), { ...cfg, remote }, tokenArg(a.token));
		console.log("ok example");
		process.exit(0);
	}
	if (a.token && a.measure) {
		await tokenMeasure(hostPort(a.connect), { ...cfg, remote }, tokenArg(a.token));
		console.log("ok token");
		process.exit(0);
	}
	if (a.token && a.revocation) {
		await revocationClient(hostPort(a.connect), { ...cfg, remote }, tokenArg(a.token), fromHex(a.root ?? ""), fromHex(a.revocation));
		console.log("ok revoked");
		process.exit(0);
	}
	if (a.token) {
		await accessClient(hostPort(a.connect), { ...cfg, remote }, tokenArg(a.token));
		console.log("ok access");
		process.exit(0);
	}
	const sc = await connectHello(hostPort(a.connect), { ...cfg, remote }, { ...hello, manifestHash: service.manifestHash }).catch((e) => fail(`Handshake: ${e.message}`));
	if (sc.remoteHello?.tokenRefs.length !== hello.tokenRefs.length || !equalBytes(sc.remoteHello.manifestHash ?? EMPTY_MANIFEST_HASH, service.manifestHash)) fail("HELLO_R passt nicht");
	// Phase 2: eigene Grenze über 64, damit der 65. Aufruf beim Server ankommt (429).
	const c = serveRpc(sc, service, { maxOutbound: 128 });
	if (a.phase2) {
		await phase2Client(c).catch((e) => fail(`Phase 2: ${(e as Error).message}`));
		console.log("ok phase2");
		closeRpc(c);
		process.exit(0);
	}
	if (a.his !== undefined) {
		// Byte-Zählung: n × "hi" in einem Source-Stream (PLANUNG 4.3)
		const s = source(c, "his", [Number(a.his)]);
		let n = 0;
		for await (const _ of s) n++;
		if (n !== Number(a.his) || (await s.result) !== n) fail("his");
		console.log("ok his");
		closeRpc(c);
		process.exit(0);
	}
	const check = (what: string, ok: boolean) => ok || fail(what);
	const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
	if (a.measure) {
		// kalt: $manifest und echo; warm: nur echo (Manifest im Cache)
		for (let i = 0; i < 2; i++) check("echo", (await invokeName(c, "echo", ["hi"]).catch((e) => fail(`Aufruf: ${e.message}`))) === "hi");
		if (profile === "pq") {
			// Profil pq: noch ein Aufbau mit bekannten Schlüsseln (Normalfall, SPEC 4.1)
			const sc2 = await connectHello(hostPort(a.connect), { ...cfg, remote }, { ...hello, manifestHash: service.manifestHash }).catch((e) => fail(`zweiter Aufbau: ${e.message}`));
			sc2.socket.destroy();
		}
		console.log(`ok level=${sc.level}`);
		closeRpc(c);
		process.exit(0);
	}
	const values: Value[] = [
		"hi",
		new Map<string | number, Value>([["a", [1, -2, 1.5, null, true, Uint8Array.of(1, 2, 3)]], ["b", "ü"], [7, false]]),
		new Uint8Array(60000).fill(0xab),
	];
	try {
		for (const v of values) check("echo", sameValue(await invokeName(c, "echo", [v]), v));
		check("unbekannte Methode", await invoke(c, 99).then(() => false, (e) => codeOf(e) === CODE.notFound));
		check("echo ohne Argument", await invokeName(c, "echo").then(() => false, (e) => codeOf(e) === CODE.badRequest));
		const d = (await describe(c)) as { echo?: { desc?: string } };
		check("$describe", d.echo?.desc === "gibt das Argument zurück");
		check("callback", (await invokeName(c, "callback", ["zurück"])) === "zurück");
		for (let i = 0; i < 100; i++) check(`echo ${i}`, (await invoke(c, 8, ["hi"])) === "hi");
		// 50 gleichzeitige Aufrufe: gehen gebündelt hinaus und kommen gebündelt zurück.
		const m0 = sentStats(c).messages;
		const res = await Promise.all(Array.from({ length: BURST }, (_, i) => invoke(c, 8, [i])));
		check("gleichzeitige Aufrufe", res.every((r, i) => r === i));
		check("Bündelung", sentStats(c).messages - m0 < BURST);
	} catch (e) {
		fail(`Aufruf: ${(e as Error).message}`);
	}
	console.log(`ok level=${sc.level}`);
	closeRpc(c);
} else {
	fail("--listen, --connect oder --local angeben");
}

/**
 * mDNS (PLANUNG 4.6, gleich in Go und Rust): `target` im LAN suchen (bzw. per Unicast an
 * `at`), die Adressen wählen und echo aufrufen. Ausgabe „ok mdns addrs=<n>“.
 */
async function mdnsClient(target: Uint8Array, at: { host: string; port: number } | undefined): Promise<string> {
	const addrs = await findMdns({ kNet: netKey(cfg.appKey), peer: target, to: at }).catch((e: Error) => fail(`mDNS: ${e.message}`));
	if (addrs.length > 0) {
		const sc = await connectAddrs(addrs, { ...cfg, remote: target }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }).catch((e: Error) => fail(`wählen: ${e.message}`));
		const c = serveRpc(sc, service, {});
		if ((await invokeName(c, "echo", ["hi"])) !== "hi") fail("echo");
		closeRpc(c);
	}
	return `ok mdns addrs=${addrs.length}`;
}

/**
 * pkarr (PLANUNG 4.7, gleich in Go und Rust): Nutzlast vom Relay holen, öffnen, Adressen wie
 * fremde filtern (mit `--dial-loopback` bleibt Loopback), wählen und echo aufrufen. Ausgabe
 * „ok pkarr addrs=<n> dialable=<m>“, „ok pkarr none“ oder „ok pkarr error=<grund>“.
 */
async function pkarrClient(target: Uint8Array, relay: string, loopback: boolean): Promise<string> {
	const payload = await fetchPkarr(relay, target).catch((e: Error) => fail(`pkarr: ${e.message}`));
	if (!payload) return "ok pkarr none";
	const r = openPkarr(payload, target, netKey(cfg.appKey), Date.now() * 1000);
	if ("error" in r) return `ok pkarr error=${r.error}`;
	const dialable = loopback ? r.addrs : dialableForeignAddrs(r.addrs);
	if (dialable.length > 0) {
		const sc = await connectAddrs(dialable, { ...cfg, remote: target }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }).catch((e: Error) => fail(`wählen: ${e.message}`));
		const c = serveRpc(sc, service, {});
		if ((await invokeName(c, "echo", ["hi"])) !== "hi") fail("echo");
		closeRpc(c);
	}
	return `ok pkarr addrs=${r.addrs.length} dialable=${dialable.length}`;
}

/**
 * Adressen finden (PLANUNG 4.5, gleich in Go und Rust): den Knoten nach dem Record von
 * `target` fragen, übernehmen, filtern, wählen und echo aufrufen.
 */
async function findClient(addr: { host: string; port: number }, hc: typeof cfg & { remote: ReturnType<typeof parsePeerIdText> }, target: Uint8Array, loopback: boolean): Promise<string> {
	const sc = await connectHello(addr, hc, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }).catch((e: Error) => fail(`Handshake: ${e.message}`));
	const c = serveRpc(sc, service, {});
	const book = createAddressBook();
	const r = takeLookupResult(book, target, await lookupPeer(c, target).catch((e: Error) => fail(`$lookup: ${e.message}`)), Date.now());
	closeRpc(c);
	if (!r) fail("$lookup: kein Record");
	const dialable = loopback ? r.addrs : dialableForeignAddrs(r.addrs);
	if (dialable.length > 0) {
		const sc2 = await connectAddrs(dialable, { ...cfg, remote: target }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }).catch((e: Error) => fail(`wählen: ${e.message}`));
		const c2 = serveRpc(sc2, service, {});
		if ((await invokeName(c2, "echo", ["hi"])) !== "hi") fail("echo");
		closeRpc(c2);
	}
	return `ok find addrs=${r.addrs.length} dialable=${dialable.length}`;
}

/**
 * Ablauf für den Zugang (gleich in Go und Rust). Reihenfolge: zuerst ohne Token, weil die
 * Tokens pro Peer gelten, solange noch eine Verbindung des Peers offen ist (8.5).
 */
async function accessClient(addr: { host: string; port: number }, hc: typeof cfg & { remote: ReturnType<typeof parsePeerIdText> }, tok: TokenBundle): Promise<void> {
	const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
	const open = async (refs: Uint8Array[], tokens: TokenBundle[]) => {
		const sc = await connectHello(addr, hc, { features: 0n, manifestHash: service.manifestHash, tokenRefs: refs });
		return serveRpc(sc, service, { tokens });
	};
	// 1. ohne Token: der Server stellt zurück und schließt nach der Frist
	const c0 = await open([], []);
	if (!(await invokeName(c0, "echo", ["x"]).then(() => false, (e) => codeOf(e) === CODE.connectionLost))) fail("ohne Token nicht geschlossen");
	closeRpc(c0);
	// 2. Token im HELLO: echo erlaubt, callback 403
	const c1 = await open(tokenRefsOf([tok]), [tok]);
	if ((await invokeName(c1, "echo", ["hi"]).catch((e) => fail(`echo: ${e.message}`))) !== "hi") fail("echo");
	if (!(await invokeName(c1, "callback", ["x"]).then(() => false, (e) => codeOf(e) === CODE.forbidden))) fail("callback nicht 403");
	closeRpc(c1);
	await new Promise((r) => setTimeout(r, 200)); // Server sieht die Verbindung zu
	// 3. nachgereicht mit $present: der zurückgestellte Aufruf kommt danach durch
	const c2 = await open([], []);
	const p = invokeName(c2, "echo", ["spät"]);
	await new Promise((r) => setTimeout(r, 100));
	await presentTokens(c2, [tok]).catch((e) => fail(`$present: ${e.message}`));
	if ((await p.catch((e) => fail(`echo nach $present: ${e.message}`))) !== "spät") fail("echo nach $present");
	closeRpc(c2);
}

type Hc = typeof cfg & { remote: ReturnType<typeof parsePeerIdText> };

/** Verbindung mit den Tokens im HELLO (Abnahme Phase 3, gleich in Go und Rust). */
async function openWith(addr: Address, hc: Hc, tokens: TokenBundle[]) {
	const sc = await connectHello(addr, hc, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) }).catch((e) => fail(`Handshake: ${e.message}`));
	return serveRpc(sc, service, { tokens });
}

/**
 * Beispiel aus SPEC 8.9: Token mit `group("admins")` und `right("echo")`, beim Server
 * `group_prefix("admins", "kontakte.")` und `group_right("admins", "lb.addrs")`.
 */
async function exampleClient(addr: { host: string; port: number }, hc: Hc, tok: TokenBundle): Promise<void> {
	const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
	const c = await openWith(addr, hc, [tok]);
	if ((await invokeName(c, "kontakte.put", ["k", "v"]).catch((e) => fail(`kontakte.put: ${e.message}`))) !== null) fail("kontakte.put");
	if (!Array.isArray(await invokeName(c, "lb.addrs").catch((e) => fail(`lb.addrs: ${e.message}`)))) fail("lb.addrs");
	if ((await invokeName(c, "echo", ["hi"]).catch((e) => fail(`echo: ${e.message}`))) !== "hi") fail("echo");
	if (!(await invokeName(c, "callback", ["x"]).then(() => false, (e) => codeOf(e) === CODE.forbidden))) fail("callback nicht 403");
	closeRpc(c);
}

/**
 * Admin-API (3b.1): admin.status, admin.peers [false], admin.log [0, false]. Die Zeile
 * enthält nur, was in allen Sprachen gleich sein muss (keine Zeiten, Ports, Pseudonyme).
 */
async function adminClient(addr: { host: string; port: number }, hc: Hc, tok: TokenBundle): Promise<string> {
	const c = await openWith(addr, hc, [tok]);
	const get = (v: Value, k: string) => (v as { [key: string]: Value })[k];
	const st = await invokeName(c, "admin.status").catch((e) => fail(`admin.status: ${e.message}`));
	const collect = async (name: string, args: Value[]) => {
		const s = await openStreamName(c, name, args);
		const out: Value[] = [];
		for (;;) {
			const r = await streamRecv(s);
			if (r.done) break;
			out.push(r.value);
		}
		return { items: out, result: await streamResult(s) };
	};
	const peers = await collect("admin.peers", [false]).catch((e) => fail(`admin.peers: ${e.message}`));
	const log = await collect("admin.log", [0, false]).catch((e) => fail(`admin.log: ${e.message}`));
	closeRpc(c);
	const p = peers.items.map((v) => `${get(v, "richtung")}:${get(v, "offene-aufrufe")}:${/^(\d+\.){3}\d+:\d+$/.test(get(v, "adresse") as string) ? "ip" : "?"}`);
	const l = log.items.map((v) => `${(v as Value[])[1]}:${(v as Value[])[4]}`);
	return `ok admin ${get(st, "version")} ${get(st, "profil")} s${get(st, "metadaten-stufe")} c${get(st, "verbindungen")} peers=${peers.result}[${p.join(",")}] log=${log.result}[${l.join(",")}]`;
}

/**
 * Admin-API schreiben (3b.2): fester Ablauf, die Zeile enthält nur Codes und Zahlen. Ein
 * Fehler gibt seinen Code aus, ein Erfolg 0 oder eine Zahl aus dem Ergebnis.
 */
async function adminWriteClient(addr: { host: string; port: number }, hc: Hc, tok: TokenBundle): Promise<string> {
	const c = await openWith(addr, hc, [tok]);
	const get = (v: Value, k: string) => (v as { [key: string]: Value })[k];
	const run = async (m: string, args: Value[], f: (v: Value) => string = () => "0") => {
		try {
			return f(await invokeName(c, m, args));
		} catch (e) {
			return isCallError(e) ? String(e.callCode) : fail(`${m}: ${(e as Error).message}`);
		}
	};
	const count = (v: Value) => String((v as Value[]).length);
	const out = [
		`roots=${await run("admin.roots.ls", [], count)}`,
		`config.set=${await run("admin.config.set", [{ limits: { admissionS: 2 } }])}`,
		`groups.set=${await run("admin.groups.set", ["ops", ["echo"], ["kontakte."]])}`,
		`groups=${await run("admin.groups.ls", [], count)}`,
		`config=${await run("admin.config.get", [], (v) => `${get(v, "mode")}/${get(get(v, "limits")!, "admissionS")}`)}`,
		`tokens=${await run("admin.tokens.ls", [], count)}`,
		`rev=${await run("admin.revocations.put", [new Uint8Array([1, 2, 3])])}`,
	];
	closeRpc(c);
	return `ok write ${out.join(" ")}`;
}

/**
 * Lokaler Transport (3b.3, gleich in Go und Rust): ohne Token roots.ls, roots.add, roots.ls,
 * roots.remove, roots.ls und echo. Gibt Zahlen und Codes aus ("ok local roots=1/2/1 …").
 */
async function localClient(addr: Address, hc: Hc, root: Uint8Array): Promise<string> {
	const c = await openWith(addr, hc, []);
	const run = async (m: string, args: Value[], f: (v: Value) => string = () => "0") => {
		try {
			return f(await invokeName(c, m, args));
		} catch (e) {
			return isCallError(e) ? String(e.callCode) : fail(`${m}: ${(e as Error).message}`);
		}
	};
	const count = (v: Value) => String((v as Value[]).length);
	const before = await run("admin.roots.ls", [], count);
	const add = await run("admin.roots.add", [root]);
	const added = await run("admin.roots.ls", [], count);
	const remove = await run("admin.roots.remove", [root]);
	const after = await run("admin.roots.ls", [], count);
	const echo = await run("echo", ["lokal"], String);
	const d = createHash("sha256").update(encodeValue(await describe(c))).digest("hex").slice(0, 16);
	const bad = await invokeName(c, "admin.config.set", [{ seed: "x" }]).then(
		() => "0",
		(e) => (isCallError(e) ? `${e.callCode} ${e.callMessage ?? ""}` : fail(`admin.config.set: ${(e as Error).message}`)),
	);
	closeRpc(c);
	return `ok local roots=${before}/${added}/${after} add=${add} remove=${remove} echo=${echo} describe=${d} schema=${bad}`;
}

/** Byte-Zählung mit Token: echo("hi") kalt (mit $manifest) und warm. */
async function tokenMeasure(addr: { host: string; port: number }, hc: Hc, tok: TokenBundle): Promise<void> {
	const c = await openWith(addr, hc, [tok]);
	for (let i = 0; i < 2; i++) if ((await invokeName(c, "echo", ["hi"]).catch((e) => fail(`echo: ${e.message}`))) !== "hi") fail("echo");
	closeRpc(c);
}

/** Geschlossener Modus (8.10): kein Manifest, Verbindung zu. Gibt die Zeit bis dahin zurück. */
async function closedClient(addr: { host: string; port: number }, hc: Hc, tokens: TokenBundle[]): Promise<number> {
	const c = await openWith(addr, hc, tokens);
	const t0 = Date.now();
	const r = await remoteManifest(c).then(
		() => "Manifest erhalten",
		(e) => (isCallError(e) && e.callCode === CODE.connectionLost ? "" : `Fehler ${e.message}`),
	);
	if (r) fail(r);
	closeRpc(c);
	return Date.now() - t0;
}

/** Ablauf für den Widerruf (gleich in Go und Rust): echo geht, Eintrag beim Client, echo 403. */
async function revocationClient(addr: { host: string; port: number }, hc: typeof cfg & { remote: ReturnType<typeof parsePeerIdText> }, tok: TokenBundle, rootId: Uint8Array, entry: Uint8Array): Promise<void> {
	const store = createRevocationStore([{ rootId, rootPqKey: tok.rootPqKey }], { pollMs: 3_600_000 });
	const sc = await connectHello(addr, hc, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf([tok]) });
	const c = serveRpc(sc, service, { tokens: [tok], revocations: store });
	if ((await invokeName(c, "echo", ["a"]).catch((e) => fail(`echo: ${e.message}`))) !== "a") fail("echo");
	const r = addRevocation(store, entry).result;
	if (r !== "ok") fail(`Eintrag: ${r}`);
	const t0 = Date.now();
	for (;;) {
		const code = await invokeName(c, "echo", ["b"]).then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));
		if (code === CODE.forbidden) break;
		if (Date.now() - t0 > 3000) fail(`nach 3 s nicht abgelehnt (${code})`);
		await new Promise((res) => setTimeout(res, 50));
	}
	closeRpc(c);
}
