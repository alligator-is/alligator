/**
 * Test peer for the interop tests (interop/run.ts), same arguments and same flow
 * as go/cmd/peer (also `--tokens n` and `--measure`).
 *
 * Access (PLANUNG 3.4): The server with `--root <hex>` runs in closed mode with
 * this root (deadline `--admission-ms`, default 10 000). The client with `--token <hex>`
 * checks access: without a token closed, with the token in HELLO echo allowed and callback 403,
 * supplied later with `$present`. Output "ok access".
 *
 * Revocation (PLANUNG 3.5): The server with `--root` polls revocations every `--poll-ms`
 * (default 15 min). The client with `--token`, `--root` and `--revocation <entry>` calls
 * echo, then puts the entry into its store and waits until the server rejects
 * echo. Output "ok revoked".
 *
 * Audit log (PLANUNG 3.6): The server with `--audit <dir>` writes its audit log there.
 *
 * Acceptance phase 3 (PLANUNG 5.3): The server with `--access <datalog>` takes these local
 * group rights and additionally offers `contacts.put` (30) and `lb.addrs` (31). The client
 * with `--token` and `--example` checks the example from SPEC 8.9 ("ok example"), with
 * `--measure` only echo("hi") cold and warm with the token in HELLO ("ok token"). With
 * `--closed` (with or without `--token`) it expects the server to give it no manifest
 * and to close the connection ("ok closed <ms>").
 *
 * Node from node.json (PLANUNG 3b.0): The server with `--config` takes roots, mode,
 * `access.datalog`, limits and the stores next to the file (`nodeFromConfig`); if the
 * configuration has local group rights, it also offers `contacts.put` and `lb.addrs`.
 *
 * Admin API (PLANUNG 3b.1): The server with `--config` offers `admin.status`, `admin.peers`
 * and `admin.log`. The client with `--token` and `--admin` calls all three and prints
 * a line that must be the same in all languages ("ok admin …").
 *
 * Admin API write (PLANUNG 3b.2): The server with `--config` also offers the writing
 * methods. The client with `--token` and `--admin-write` calls a fixed sequence
 * (roots.ls, config.set, groups.set, groups.ls, config.get, tokens.ls, revocations.put) and
 * prints only codes and numbers ("ok write …"), the same in all languages.
 *
 * Local transport (PLANUNG 3b.3): The server with `--config` additionally listens on the
 * named pipe or Unix socket (`--local <path>`, otherwise the default address); there
 * every call is allowed without a token. The client with `--local <path>`, `--remote` and `--root`
 * adds the root locally, removes it again and prints a line that must be the same in all
 * languages ("ok local …"); plus (3b.4) the first 8 bytes of the SHA-256 of
 * `$describe` and the answer to `admin.config.set` with an unknown key.
 *
 * Finding addresses (PLANUNG 4.5): The server publishes `--announce <ma,…>` (with
 * `--announce-self` the address it is bound to; only for tests, usually loopback). With
 * `--join <host:port> --join-remote <peer-id>` it connects, before the "listening" line, to
 * this node and asks `$lookup` there once (after that the other side may send on the
 * connection, SPEC 4). The client with `--find <peer-id>` asks the node from `--connect` for
 * the record, filters the addresses as for foreign records (with `--dial-loopback` loopback
 * stays, only for tests), dials them and calls echo. Output
 * "ok find addrs=<n> dialable=<m>", the same in all languages.
 *
 * pkarr (PLANUNG 4.7): The server with `--pkarr <relay-url>` (or `pkarr` in node.json)
 * publishes the addresses of its record before the "listening" line (` pkarr=<n>` at the
 * end of the line). The client with `--pkarr-find <peer-id> --pkarr-relay <url>` fetches and
 * opens the entry, dials and calls echo.
 *
 * Languages of `$describe` (PLANUNG MB.2): `echo` has its text in English, German and French.
 * The client with `--describe <languages>` (comma-separated, an empty one asks with `[]`) prints the
 * text of echo in each, then the codes for three wrong arguments:
 * "ok describe -=…; de=…; bad=400,400,400".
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
import { DEFAULT_LIMITS, serveNode } from "../limits.ts";
import { METHOD } from "../manifest.ts";
import type { HandshakeConfig } from "../noise.ts";
import { callError, closeRpc, CODE, createService, describe, describeIn, invoke, invokeName, isCallError, openStreamName, remoteManifest, sameValue, sentStats, serveRpc, streamRecv, streamResult, type RpcConn } from "../rpc.ts";
import { connectHello, type Address } from "../transport.ts";
import { configLocalPath, serveLocal } from "../local.ts";
import { createAccess, tokenRefsOf } from "../access.ts";
import { addRoot, createAuthorizer, setRootScope, type TokenBundle } from "../authorizer.ts";
import { parseTokenText } from "../roots.ts";
import { presentTokens } from "../rpc.ts";
import { addRevocation, createRevocationStore } from "../revocations.ts";
import { createAuditLog } from "../audit.ts";
import { nodeFromConfig } from "../node.ts";
import { adminMethods, adminWriteMethods, createAdmin, trackConn } from "../admin.ts";
import { ADMIN_INVITE_IDS, adminInviteMethods } from "../invites.ts";
import { adminPrivacyMethods } from "../privacy.ts";
import { source } from "../api.ts";
import { fastClient, fastMethods } from "./fast.ts";
import { phase2Client, phase2Methods } from "./phase2.ts";
import { createAddressBook } from "../addrrecord.ts";
import { createLookup, dialableForeignAddrs, setAnnounce, takeLookupResult } from "../lookup.ts";
import { parseMultiaddr } from "../multiaddr.ts";
import { connectAddrs } from "../dial.ts";
import { findMdns, localIps, netKey, serveMdns } from "../mdns.ts";
import { PKARR_REPUBLISH_MS } from "../pkarr.ts";
import { createPkarr, findPkarr, publishPkarr } from "../pkarr-relay.ts";
import { lookupPeer } from "../rpc.ts";
import { createLoadMeter, loadMethods } from "../load.ts";
import { balancedCall, closeBalancer, createBalancer, providerState } from "../distribute.ts";
import { toHex } from "../bytes.ts";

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
		fast: { type: "boolean", default: false },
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
		work: { type: "string" },
		"work-fail": { type: "string" },
		load: { type: "boolean", default: false },
		balance: { type: "string" },
		calls: { type: "string", default: "9" },
		"until-paused": { type: "string" },
		held: { type: "string" },
		group: { type: "string" },
		describe: { type: "string" },
		"scoped-root": { type: "string" },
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

// --config node.json (PLANUNG 3.2): seed, appKey, profile and address from the file; invalid = exit 2.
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
/** `--token`: hex (only the token) or the text form `alt1…` with seal and key (11.2). */
function tokenArg(t: string): TokenBundle {
	return /^alt1/i.test(t.trim()) ? parseTokenText(t) : { token: fromHex(t) };
}

// --connect also as multiaddr /ip4|ip6|dns…/…/tcp/… (SPEC 2)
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
if (seed.length !== 32) fail("seed missing or invalid");
const profile = (node?.config.profile ?? a.profile) as Profile;
const cfg = { profile, appKey: node?.config.appKey ?? a["app-key"]!, seed };
const listenAt = a.listen ?? (node?.config.listen[0] ? listenHostPort(node.config.listen[0]) : undefined);
// Level from node.json (11.4), unless --level is given explicitly
const level = Number(a.level ?? node?.config.metadata ?? 0);
const hello = { features: BigInt(level), tokenRefs: Array.from({ length: Number(a.tokens) }, () => new Uint8Array(HASH_SIZE).fill(1)) };

// Node from node.json (3b.0) with admin API (3b.1), only on the server
const fromConfig = node && listenAt ? await nodeFromConfig(node) : undefined;
const admin = fromConfig ? createAdmin({ peerId: fromConfig.identity.peerId, profile, level, audit: fromConfig.rpc.audit }) : undefined;

/** Number of concurrent calls in the client (below the limit of 64). */
const BURST = 50;

// echo (8) returns the argument; callback (9) calls echo on the caller.
const service = createService([
	{
		name: "echo",
		id: 8,
		describe: { desc: { en: "returns the argument", de: "gibt das Argument zurück", fr: "renvoie l'argument" } },
		handler: (c) => {
			if (c.args.length !== 1) throw callError(CODE.badRequest, "one argument");
			return c.args[0]!;
		},
	},
	{ name: "callback", id: 9, handler: (c, signal) => invokeName(c.conn, "echo", c.args, signal) },
	...phase2Methods(),
	...fastMethods(),
	// Example from SPEC 8.9, only on the server with --access or group rights in node.json
	// (otherwise the manifest stays the same)
	...(a.access !== undefined || (node?.access.length ?? 0) > 0
		? [
				{ name: "contacts.put", id: 30, handler: () => null },
				{ name: "lb.addrs", id: 31, handler: () => [] },
			]
		: []),
	// Load balancing (PLANUNG 4e.4): lb.work answers --work or the error --work-fail;
	// --load offers node.load.get and node.load.watch (12.5)
	...(a.work !== undefined
		? [
				{
					name: "lb.work",
					id: 32,
					handler: () => {
						if (a["work-fail"]) throw callError(Number(a["work-fail"]));
						return a.work!;
					},
				},
			]
		: []),
	...(a.load ? loadMethods(createLoadMeter({ max: 64, open: () => 0 })) : []),
	...(admin ? adminMethods(admin) : []),
	...(fromConfig ? adminWriteMethods(fromConfig) : []),
	...(fromConfig && admin ? adminPrivacyMethods(fromConfig, admin) : []),
	// invitations without .accept (the peer does not dial as a node)
	...(fromConfig && admin ? adminInviteMethods(fromConfig, admin, ADMIN_INVITE_IDS) : []),
]);

if (listenAt) {
	const id = createIdentity(seed, profile);
	const local = a.access !== undefined ? parseAccess(a.access) : [];
	const access = a.root ? createAccess(await createAuthorizer({ profile, node: id.peerId, roots: [fromHex(a.root)], access: local }), { admissionMs: Number(a["admission-ms"]) }) : undefined;
	const revocations = a.root ? createRevocationStore([{ rootId: fromHex(a.root) }], { pollMs: Number(a["poll-ms"]) }) : undefined;
	const lookup = fromConfig?.lookup ?? createLookup(id, createAddressBook(), []);
	if (a.announce !== undefined) setAnnounce(lookup, a.announce.split(",").filter((x) => x).map(parseMultiaddr));
	// --held: an own token (e.g. a zone, PLANUNG 4e.6); its ref goes into HELLO_R
	const held = a.held ? { tokens: [tokenArg(a.held)] } : {};
	const rpc = fromConfig?.rpc ?? { access, revocations, audit: a.audit ? createAuditLog({ dir: a.audit }) : undefined, lookup, ...held };
	const onConn = admin ? (c: RpcConn) => trackConn(admin, c, "in") : undefined;
	// without node.json: the interop clients fetch the static key many times in a row from 127.0.0.1 (Q9)
	const nodeCfg = { accept: { handshake: cfg }, hello, rpc, limits: fromConfig?.limits ?? { ...DEFAULT_LIMITS, keyFetchesPerIp: 1_000_000 }, onConn };
	if (fromConfig) {
		let path: string | undefined;
		try {
			path = a.local ?? configLocalPath(node!.config.local, id.peerId, dirname(a.config!));
		} catch (e) {
			fail((e as Error).message);
		}
		if (path) await serveLocal(service, nodeCfg, path).catch((e: Error) => fail(`local transport ${path}: ${e.message}`));
	}
	const server = serveNode(service, nodeCfg);
	const { host, port } = typeof listenAt === "string" ? hostPort(listenAt) : listenAt;
	server.listen(port, host, async () => {
		const addr = server.address() as AddressInfo;
		if (a["announce-self"]) setAnnounce(lookup, [parseMultiaddr(`/${addr.family === "IPv6" ? "ip6" : "ip4"}/${addr.address}/tcp/${addr.port}`)]);
		if (a.join) {
			// Register with the other node: keep the connection open, $lookup once (SPEC 4)
			const sc = await connectHello(hostPort(a.join), { ...cfg, remote: parsePeerIdText(a["join-remote"] ?? "") }, { ...hello, manifestHash: service.manifestHash }).catch((e: Error) => fail(`join: ${e.message}`));
			const j = serveRpc(sc, service, rpc);
			await lookupPeer(j, sc.remotePeerId!).catch((e: Error) => fail(`join: ${e.message}`));
		}
		// mDNS (step 4.6): only with --mdns (multicast with "multicast", otherwise unicast to host:port for
		// testing); can be switched off in node.json with "mdns": false
		let mdnsAt = "";
		if (a.mdns && (node?.config.mdns.answer ?? true)) {
			const r = await serveMdns({ kNets: () => [netKey(cfg.appKey)], peer: id.peerId, tcpPort: addr.port, ips: () => localIps(addr.address), bind: a.mdns === "multicast" ? undefined : hostPort(a.mdns) }).catch((e: Error) => fail(`mDNS: ${e.message}`));
			mdnsAt = ` mdns=${r.port}`;
		}
		// pkarr (step 4.7): only with --pkarr <relay> or "pkarr" in node.json; publishes the
		// addresses of its own record, then again every 45 min
		const relays = a.pkarr ? [a.pkarr] : (node?.config.pkarr ?? []);
		let pkarrAt = "";
		if (relays.length > 0) {
			const publish = () => {
				const e = createPkarr(id, netKey(cfg.appKey), lookup.announce, Date.now() * 1000, crypto.getRandomValues(new Uint8Array(12)));
				return Promise.all(relays.map((r) => publishPkarr(r, e.name, e.payload)));
			};
			await publish().catch((e: Error) => fail(`pkarr: ${e.message}`));
			setInterval(() => publish().catch(() => {}), PKARR_REPUBLISH_MS).unref();
			pkarrAt = ` pkarr=${relays.length}`;
		}
		console.log(`listening ${addr.address}:${addr.port} ${peerIdText(id.peerId)}${mdnsAt}${pkarrAt}`);
	});
} else if (a.balance) {
	console.log(await balanceClient(a.balance, Number(a.calls)));
	process.exit(0);
} else if (a["pkarr-find"]) {
	console.log(await pkarrClient(parsePeerIdText(a["pkarr-find"]), a["pkarr-relay"] ?? fail("--pkarr-relay missing"), a["dial-loopback"]!));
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
	if (a.describe !== undefined) {
		console.log(await describeClient(hostPort(a.connect), { ...cfg, remote }, a.describe.split(",")));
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
	if (sc.remoteHello?.tokenRefs.length !== hello.tokenRefs.length || !equalBytes(sc.remoteHello.manifestHash ?? EMPTY_MANIFEST_HASH, service.manifestHash)) fail("HELLO_R does not match");
	// Phase 2: own limit above 64 so that the 65th call reaches the server (429).
	const c = serveRpc(sc, service, { maxOutbound: 128 });
	if (a.phase2) {
		await phase2Client(c).catch((e) => fail(`Phase 2: ${(e as Error).message}`));
		console.log("ok phase2");
		closeRpc(c);
		process.exit(0);
	}
	if (a.fast) {
		console.log(`ok fast ${await fastClient(c).catch((e) => fail(`fast: ${(e as Error).message}`))}`);
		closeRpc(c);
		process.exit(0);
	}
	if (a.his !== undefined) {
		// Byte count: n × "hi" in one source stream (PLANUNG 4.3)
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
		// cold: $manifest and echo; warm: only echo (manifest in cache)
		for (let i = 0; i < 2; i++) check("echo", (await invokeName(c, "echo", ["hi"]).catch((e) => fail(`call: ${e.message}`))) === "hi");
		if (profile === "pq") {
			// Profile pq: one more setup with known keys (normal case, SPEC 4.1)
			const sc2 = await connectHello(hostPort(a.connect), { ...cfg, remote }, { ...hello, manifestHash: service.manifestHash }).catch((e) => fail(`second setup: ${e.message}`));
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
		check("unknown method", await invoke(c, 99).then(() => false, (e) => codeOf(e) === CODE.notFound));
		check("echo without argument", await invokeName(c, "echo").then(() => false, (e) => codeOf(e) === CODE.badRequest));
		const d = (await describe(c)) as { echo?: { desc?: string } };
		check("$describe", d.echo?.desc === "returns the argument");
		check("callback", (await invokeName(c, "callback", ["back"])) === "back");
		for (let i = 0; i < 100; i++) check(`echo ${i}`, (await invoke(c, 8, ["hi"])) === "hi");
		// 50 concurrent calls: go out batched and come back batched.
		const m0 = sentStats(c).messages;
		const res = await Promise.all(Array.from({ length: BURST }, (_, i) => invoke(c, 8, [i])));
		check("concurrent calls", res.every((r, i) => r === i));
		check("batching", sentStats(c).messages - m0 < BURST);
	} catch (e) {
		fail(`call: ${(e as Error).message}`);
	}
	console.log(`ok level=${sc.level}`);
	closeRpc(c);
} else {
	fail("specify --listen, --connect or --local");
}

/**
 * mDNS (PLANUNG 4.6, same in Go and Rust): search for `target` in the LAN (or via unicast to
 * `at`), dial the addresses and call echo. Output "ok mdns addrs=<n>".
 */
async function mdnsClient(target: Uint8Array, at: { host: string; port: number } | undefined): Promise<string> {
	const addrs = await findMdns({ kNet: netKey(cfg.appKey), peer: target, to: at }).catch((e: Error) => fail(`mDNS: ${e.message}`));
	if (addrs.length > 0) {
		const sc = await connectAddrs(addrs, { ...cfg, remote: target }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }).catch((e: Error) => fail(`dial: ${e.message}`));
		const c = serveRpc(sc, service, {});
		if ((await invokeName(c, "echo", ["hi"])) !== "hi") fail("echo");
		closeRpc(c);
	}
	return `ok mdns addrs=${addrs.length}`;
}

/**
 * pkarr (PLANUNG 4.7, same in Go and Rust): fetch the payload from the relay, open it, filter
 * addresses like foreign ones (with `--dial-loopback` loopback stays), dial and call echo. Output
 * "ok pkarr addrs=<n> dialable=<m>" or "ok pkarr none".
 */
async function pkarrClient(target: Uint8Array, relay: string, loopback: boolean): Promise<string> {
	const addrs = await findPkarr(relay, target, [netKey(cfg.appKey)], Date.now()).catch((e: Error) => fail(`pkarr: ${e.message}`));
	if (addrs.length === 0) return "ok pkarr none";
	const dialable = loopback ? addrs : dialableForeignAddrs(addrs);
	if (dialable.length > 0) {
		const sc = await connectAddrs(dialable, { ...cfg, remote: target }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }).catch((e: Error) => fail(`dial: ${e.message}`));
		const c = serveRpc(sc, service, {});
		if ((await invokeName(c, "echo", ["hi"])) !== "hi") fail("echo");
		closeRpc(c);
	}
	return `ok pkarr addrs=${addrs.length} dialable=${dialable.length}`;
}

/**
 * Finding addresses (PLANUNG 4.5, same in Go and Rust): ask the node for the record of
 * `target`, take it over, filter, dial and call echo.
 */
async function findClient(addr: { host: string; port: number }, hc: typeof cfg & { remote: ReturnType<typeof parsePeerIdText> }, target: Uint8Array, loopback: boolean): Promise<string> {
	const sc = await connectHello(addr, hc, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }).catch((e: Error) => fail(`Handshake: ${e.message}`));
	const c = serveRpc(sc, service, {});
	const book = createAddressBook();
	const r = takeLookupResult(book, target, await lookupPeer(c, target).catch((e: Error) => fail(`$lookup: ${e.message}`)), Date.now());
	closeRpc(c);
	if (!r) fail("$lookup: no record");
	const dialable = loopback ? r.addrs : dialableForeignAddrs(r.addrs);
	if (dialable.length > 0) {
		const sc2 = await connectAddrs(dialable, { ...cfg, remote: target }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] }).catch((e: Error) => fail(`dial: ${e.message}`));
		const c2 = serveRpc(sc2, service, {});
		if ((await invokeName(c2, "echo", ["hi"])) !== "hi") fail("echo");
		closeRpc(c2);
	}
	return `ok find addrs=${r.addrs.length} dialable=${dialable.length}`;
}

/**
 * Flow for access (same in Go and Rust). Order: first without a token, because the
 * tokens apply per peer as long as a connection of the peer is still open (8.5).
 */
async function accessClient(addr: { host: string; port: number }, hc: typeof cfg & { remote: ReturnType<typeof parsePeerIdText> }, tok: TokenBundle): Promise<void> {
	const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
	const open = async (refs: Uint8Array[], tokens: TokenBundle[]) => {
		const sc = await connectHello(addr, hc, { features: 0n, manifestHash: service.manifestHash, tokenRefs: refs });
		return serveRpc(sc, service, { tokens });
	};
	// 1. without a token: the server defers and closes after the deadline
	const c0 = await open([], []);
	if (!(await invokeName(c0, "echo", ["x"]).then(() => false, (e) => codeOf(e) === CODE.connectionLost))) fail("not closed without token");
	closeRpc(c0);
	// 2. token in HELLO: echo allowed, callback 403
	const c1 = await open(tokenRefsOf([tok]), [tok]);
	if ((await invokeName(c1, "echo", ["hi"]).catch((e) => fail(`echo: ${e.message}`))) !== "hi") fail("echo");
	if (!(await invokeName(c1, "callback", ["x"]).then(() => false, (e) => codeOf(e) === CODE.forbidden))) fail("callback not 403");
	closeRpc(c1);
	await new Promise((r) => setTimeout(r, 200)); // server sees the connection closed
	// 3. supplied later with $present: the deferred call gets through afterwards
	const c2 = await open([], []);
	const p = invokeName(c2, "echo", ["late"]);
	await new Promise((r) => setTimeout(r, 100));
	await presentTokens(c2, [tok]).catch((e) => fail(`$present: ${e.message}`));
	if ((await p.catch((e) => fail(`echo after $present: ${e.message}`))) !== "late") fail("echo after $present");
	closeRpc(c2);
}

type Hc = typeof cfg & { remote: ReturnType<typeof parsePeerIdText> };

/** Connection with the tokens in HELLO (acceptance phase 3, same in Go and Rust). */
async function openWith(addr: Address, hc: Hc, tokens: TokenBundle[]) {
	const sc = await connectHello(addr, hc, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) }).catch((e) => fail(`Handshake: ${e.message}`));
	return serveRpc(sc, service, { tokens });
}

/**
 * Example from SPEC 8.9: token with `group("admins")` and `right("echo")`, on the server
 * `group_prefix("admins", "contacts.")` and `group_right("admins", "lb.addrs")`.
 */
async function exampleClient(addr: { host: string; port: number }, hc: Hc, tok: TokenBundle): Promise<void> {
	const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
	const c = await openWith(addr, hc, [tok]);
	if ((await invokeName(c, "contacts.put", ["k", "v"]).catch((e) => fail(`contacts.put: ${e.message}`))) !== null) fail("contacts.put");
	if (!Array.isArray(await invokeName(c, "lb.addrs").catch((e) => fail(`lb.addrs: ${e.message}`)))) fail("lb.addrs");
	if ((await invokeName(c, "echo", ["hi"]).catch((e) => fail(`echo: ${e.message}`))) !== "hi") fail("echo");
	if (!(await invokeName(c, "callback", ["x"]).then(() => false, (e) => codeOf(e) === CODE.forbidden))) fail("callback not 403");
	closeRpc(c);
}

/**
 * Admin API (3b.1): admin.status, admin.peers [false], admin.log [0, false]. The line
 * contains only what must be the same in all languages (no times, ports, pseudonyms).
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
	const p = peers.items.map((v) => `${get(v, "direction")}:${get(v, "open-calls")}:${/^(\d+\.){3}\d+:\d+$/.test(get(v, "address") as string) ? "ip" : "?"}`);
	const l = log.items.map((v) => `${(v as Value[])[1]}:${(v as Value[])[4]}`);
	return `ok admin ${get(st, "version")} ${get(st, "profile")} s${get(st, "metadata-level")} c${get(st, "connections")} peers=${peers.result}[${p.join(",")}] log=${log.result}[${l.join(",")}]`;
}

/**
 * Admin API write (3b.2): fixed sequence, the line contains only codes and numbers. An
 * error prints its code, a success 0 or a number from the result.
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
		`groups.set=${await run("admin.groups.set", ["ops", ["echo"], ["contacts."]])}`,
		`groups=${await run("admin.groups.ls", [], count)}`,
		`config=${await run("admin.config.get", [], (v) => `${get(v, "mode")}/${get(get(v, "limits")!, "admissionS")}`)}`,
		`tokens=${await run("admin.tokens.ls", [], count)}`,
		`rev=${await run("admin.revocations.put", [new Uint8Array([1, 2, 3])])}`,
	];
	closeRpc(c);
	return `ok write ${out.join(" ")}`;
}

/**
 * Local transport (3b.3, same in Go and Rust): without a token roots.ls, roots.add, roots.ls,
 * roots.remove, roots.ls and echo. Prints numbers and codes ("ok local roots=1/2/1 …").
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
	const echo = await run("echo", ["local"], String);
	const d = createHash("sha256").update(encodeValue(await describe(c))).digest("hex").slice(0, 16);
	const bad = await invokeName(c, "admin.config.set", [{ seed: "x" }]).then(
		() => "0",
		(e) => (isCallError(e) ? `${e.callCode} ${e.callMessage ?? ""}` : fail(`admin.config.set: ${(e as Error).message}`)),
	);
	closeRpc(c);
	return `ok local roots=${before}/${added}/${after} add=${add} remove=${remove} echo=${echo} describe=${d} schema=${bad}`;
}

/** Byte count with token: echo("hi") cold (with $manifest) and warm. */
async function tokenMeasure(addr: { host: string; port: number }, hc: Hc, tok: TokenBundle): Promise<void> {
	const c = await openWith(addr, hc, [tok]);
	for (let i = 0; i < 2; i++) if ((await invokeName(c, "echo", ["hi"]).catch((e) => fail(`echo: ${e.message}`))) !== "hi") fail("echo");
	closeRpc(c);
}

/** Closed mode (8.10): no manifest, connection closed. Returns the time until then. */
async function closedClient(addr: { host: string; port: number }, hc: Hc, tokens: TokenBundle[]): Promise<number> {
	const c = await openWith(addr, hc, tokens);
	const t0 = Date.now();
	const r = await remoteManifest(c).then(
		() => "got manifest",
		(e) => (isCallError(e) && e.callCode === CODE.connectionLost ? "" : `error ${e.message}`),
	);
	if (r) fail(r);
	closeRpc(c);
	return Date.now() - t0;
}

/** Flow for revocation (same in Go and Rust): echo works, entry at the client, echo 403. */
async function revocationClient(addr: { host: string; port: number }, hc: typeof cfg & { remote: ReturnType<typeof parsePeerIdText> }, tok: TokenBundle, rootId: Uint8Array, entry: Uint8Array): Promise<void> {
	const store = createRevocationStore([{ rootId, rootPqKey: tok.rootPqKey }], { pollMs: 3_600_000 });
	const sc = await connectHello(addr, hc, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf([tok]) });
	const c = serveRpc(sc, service, { tokens: [tok], revocations: store });
	if ((await invokeName(c, "echo", ["a"]).catch((e) => fail(`echo: ${e.message}`))) !== "a") fail("echo");
	const r = addRevocation(store, entry).result;
	if (r !== "ok") fail(`entry: ${r}`);
	const t0 = Date.now();
	for (;;) {
		const code = await invokeName(c, "echo", ["b"]).then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));
		if (code === CODE.forbidden) break;
		if (Date.now() - t0 > 3000) fail(`not rejected after 3 s (${code})`);
		await new Promise((res) => setTimeout(res, 50));
	}
	closeRpc(c);
}

/**
 * Load balancing (PLANUNG 4e.4): `--balance host:port=peer,…` distributes `--calls` calls of
 * `lb.work` round robin over exactly these providers (dialed when needed) and prints the
 * answers and the state of each provider, e.g. a busy one `avoid` and an unreachable one `paused`.
 * With `--group a,b` only providers that prove one of the groups with a token of `--root` (4e.6).
 * With `--until-paused <peer>` it then goes on calling until that provider is paused: no call
 * waits for a dial when others answer.
 */
async function balanceClient(list: string, calls: number): Promise<string> {
	const providers = list.split(",").map((x) => {
		const [addr, peer] = x.split("=");
		return { addr: hostPort(addr!), peer: parsePeerIdText(peer!) };
	});
	const own = createIdentity(seed, profile).peerId;
	const access = a.root ? createAccess(await createAuthorizer({ profile, node: own, roots: [fromHex(a.root)] }), { mode: "open" }) : undefined;
	// --scoped-root <hex>=<g1,g2>: another root that only confirms these groups (PLANUNG BR9)
	if (access && a["scoped-root"]) {
		const [h, g] = a["scoped-root"].split("=");
		addRoot(access.authorizer, fromHex(h!));
		setRootScope(access.authorizer, fromHex(h!), { prefixes: [], groups: g ? g.split(",") : [] });
	}
	const needs = a.group ? { must: { groups: [a.group.split(",")] } } : undefined;
	const b = createBalancer({
		providers: providers.map((p) => p.peer),
		only: true,
		dial: async (peer) => {
			const p = providers.find((x) => toHex(x.peer) === toHex(peer))!;
			return serveRpc(await connectHello(p.addr, { ...cfg, remote: peer }, hello), undefined, access ? { access } : {});
		},
	});
	const names = new Set<string>();
	let ok = 0;
	const work = () => balancedCall(b, "lb.work", [], { mode: "roundRobin", ...(needs ? { needs } : {}) });
	for (let i = 0; i < calls; i++) {
		names.add(String(await work().catch((e: Error) => fail(`lb.work: ${e.message}`))));
		ok++;
	}
	const state = new Map(providers.map((p) => [peerIdText(p.peer), providerState(b, p.peer)]));
	if (a["until-paused"]) {
		const down = parsePeerIdText(a["until-paused"]);
		for (const end = Date.now() + 20_000; providerState(b, down) !== "paused" && Date.now() < end; ) {
			await work().catch(() => undefined);
			await new Promise((res) => setTimeout(res, 50));
		}
		// only this one: 5 s after its 429 the busy one may be asked again
		state.set(a["until-paused"], providerState(b, down));
	}
	const states = [...state].map(([p, s]) => `${p}:${s}`).sort();
	await closeBalancer(b);
	return `balance ok=${ok} answered=${[...names].sort().join(",")} states=${states.join(",")}`;
}

/** Texts of echo in the given languages and the answers to wrong arguments (PLANUNG MB.2). */
async function describeClient(at: { host: string; port: number }, hs: HandshakeConfig, langs: string[]): Promise<string> {
	const sc = await connectHello(at, hs, { features: 0n, tokenRefs: [] }).catch((e: Error) => fail(`Handshake: ${e.message}`));
	const c = serveRpc(sc, undefined, {});
	const out: string[] = [];
	for (const lang of langs) {
		const d = (await describeIn(c, lang).catch((e: Error) => fail(`$describe: ${e.message}`))) as { echo?: { desc?: Value } };
		out.push(`${lang || "-"}=${d.echo?.desc}`);
	}
	const code = (args: Value[]) => invoke(c, METHOD.describe, args).then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));
	const bad = [await code(["a".repeat(36)]), await code(["de", "fr"]), await code([1])];
	closeRpc(c);
	return `ok describe ${out.join("; ")}; bad=${bad.join(",")}`;
}
