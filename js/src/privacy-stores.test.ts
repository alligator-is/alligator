// Access and deletion cover every store of a node that names a peer (SPEC 13.4, PLANUNG RF26):
// own devices, .from of own tokens, node.json, address records, failed setups. The last test
// reminds of the two methods when a new store appears.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { storePut } from "./access.ts";
import { createAddressRecord, getAddressRecord, putAddressRecord } from "./addrrecord.ts";
import { ADMIN_DESCRIBE, type AdminState, createAdmin } from "./admin.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import { tokenRevocationIds } from "./biscuit.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity, peerIdText, type PeerId } from "./identity.ts";
import { INVITE_DEVICES_FILE, saveInviteDevices } from "./invite-devices.ts";
import { INVITE_DIR } from "./invites.ts";
import { ownRecord } from "./lookup.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, keepForeignToken, nodeFromConfig, type NodeSetup, saveHeld } from "./node.ts";
import { privacyDelete, privacyExport } from "./privacy.ts";
import { KEY_TODO_FILE, saveKeyTodo } from "./key-todo.ts";
import { createKeyRing, makeRenewal, renewalMark, RENEWALS_FILE, type RenewalSigner, saveKeyRing, takeRenewal } from "./renewals.ts";
import { checkSchema } from "./schema.ts";
import { addRevocation } from "./revocations.ts";
import { createRoot, issueToken, rootIdText, signRevocation } from "./roots.ts";
import { nodeCall, nodeConnect, runNode } from "./run.ts";
import { ticketText } from "./ticket.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
/** Invitation root of peer 5, which is an own device of the node. */
const deviceRoot = createRoot(seed(15), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const id = (n: number) => createIdentity(seed(n), "classic");
const peerOf = (n: number): PeerId => id(n).peerId;
const AT = "/ip4/127.0.0.1/tcp/4105";
type Obj = { [k: string]: Value };

function folder(t: TestContext, own: number, json: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-stores-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	return dir;
}

/** The files of the node that name the peer: as bytes, as hex or in text form. */
function filesNaming(dir: string, peer: PeerId): string[] {
	const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
	const forms = [Buffer.from(peer), Buffer.from(toHex(peer)), Buffer.from(peerIdText(peer))];
	return files.filter((f) => forms.some((x) => readFileSync(f).includes(x))).map((f) => f.slice(dir.length + 1).replaceAll("\\", "/")).sort();
}

/** Node 2 with peer 5 in every store on disk; 6 and 8 are other peers. */
async function filled(t: TestContext): Promise<{ dir: string; n: NodeSetup; s: AdminState; ticket: string; mine: TokenBundle; refs: Uint8Array[]; now: number }> {
	const ticket = ticketText({ peerId: peerOf(5), addrs: [parseMultiaddr(AT)] });
	const dir = folder(t, 2, {
		roots: [rootIdText(root.rootId), { id: rootIdText(deviceRoot.rootId), scope: { groups: ["guests"] } }],
		invite: { groups: ["guests"] },
		peers: { anna: peerIdText(peerOf(5)), bert: peerIdText(peerOf(6)), laptop: ticket },
		connect: { keep: [peerIdText(peerOf(6)), ticket] },
		relay: { use: [`/ip4/127.0.0.1/tcp/4106/alg-relay/${peerIdText(peerOf(5))}`] },
		dht: { bootstrap: [`/ip4/127.0.0.1/udp/4107`, `/ip4/127.0.0.1/udp/4108/alg-dht/${peerIdText(peerOf(5))}`] },
	});
	const now = Date.now();
	// peer 6 excludes peer 5 from the network (2.6)
	const ring = createKeyRing("test");
	const renewed = makeRenewal(ring, { identity: id(6) }, now, { out: [peerOf(5)] });
	assert.equal(takeRenewal(ring, renewed.entry, [renewed.key], now, () => ({ by: [renewalMark(peerOf(13))] })), "ok");
	saveKeyRing(join(dir, RENEWALS_FILE), ring);
	// and this node has peer 7 on its list
	saveKeyTodo(dir, { guest: false, founder: false, peers: [{ peer: peerOf(5), since: now, state: "done" }, { peer: peerOf(7), since: now, state: "wait" }] });
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const s = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	saveInviteDevices(dir, {
		devices: [
			{ peer: peerOf(5), rootId: deviceRoot.rootId, lost: false, todo: [{ op: 0, peer: peerOf(6) }] },
			{ peer: peerOf(8), rootId: createRoot(seed(18), "classic").rootId, lost: false, todo: [{ op: 1, peer: peerOf(5) }, { op: 0, peer: peerOf(6) }] },
		],
		gone: [{ contact: peerOf(6), lost: peerOf(5) }, { contact: peerOf(6), lost: peerOf(9) }],
	});
	const held = (right: string) => issueToken(createRoot(seed(16), "classic"), { holder: n.identity.peerId, rights: [right], expires: EXP });
	const refs = [
		keepForeignToken(n, seedRoot(16), await held("a"), { peer: peerOf(5), at: 1_700_000_000, devices: [peerOf(8)] }),
		keepForeignToken(n, seedRoot(16), await held("b"), { peer: peerOf(8), at: 1_700_000_001, devices: [peerOf(5), peerOf(9)], lost: [peerOf(5)] }),
	];
	keepForeignToken(n, seedRoot(16), await held("c"), { peer: peerOf(6), at: 1_700_000_002 });
	const mine = await issueToken(root, { holder: peerOf(5), rights: ["echo"], expires: EXP });
	storePut(n.rpc.access!.store, mine);
	assert.equal(addRevocation(n.rpc.revocations!, signRevocation(root, 1, tokenRevocationIds(mine.token)[0]!, 0)).result, "ok");
	assert.equal(putAddressRecord(n.lookup.book, createAddressRecord(id(5), [parseMultiaddr(AT)], 3600, now), now).result, "ok");
	return { dir, n, s, ticket, mine, refs, now };
}
const seedRoot = (b: number) => createRoot(seed(b), "classic").rootId;

test("the export names every store with the peer (RF26)", async (t) => {
	const { n, s, ticket, refs, now } = await filled(t);
	const e = privacyExport(n, s, peerOf(5)) as Obj;
	assert.deepEqual(e.devices, [{ root: deviceRoot.rootId, lost: false }]);
	assert.deepEqual(e.reports, [
		{ to: peerOf(5), about: peerOf(6), kind: "revoke" },
		{ to: peerOf(8), about: peerOf(5), kind: "lost" },
		{ to: peerOf(6), about: peerOf(5), kind: "gone" },
	]);
	const from: Value[] = [
		{ ref: refs[0]!, peer: peerOf(5), time: 1_700_000_000, devices: [peerOf(8)], lost: [], key: false },
		{ ref: refs[1]!, peer: peerOf(8), time: 1_700_000_001, devices: [peerOf(5), peerOf(9)], lost: [peerOf(5)], key: false },
	];
	if (toHex(refs[0]!) > toHex(refs[1]!)) from.reverse();
	assert.deepEqual(e.from, from);
	assert.deepEqual(e.config, [
		{ path: "roots[1]", value: rootIdText(deviceRoot.rootId) },
		{ path: "peers.anna", value: peerIdText(peerOf(5)) },
		{ path: "peers.laptop", value: ticket },
		{ path: "connect.keep[1]", value: ticket },
		{ path: "relay.use[0]", value: `/ip4/127.0.0.1/tcp/4106/alg-relay/${peerIdText(peerOf(5))}` },
		{ path: "dht.bootstrap[1]", value: `/ip4/127.0.0.1/udp/4108/alg-dht/${peerIdText(peerOf(5))}` },
	]);
	assert.deepEqual(e.records, [{ addresses: [AT], time: now, until: now + 3_600_000 }]);
	assert.deepEqual(e.attempts, []);
	assert.deepEqual(e.renewals, [{ out: true, time: now, waiting: null, signed: [], passed: [] }]);
	assert.deepEqual((privacyExport(n, s, peerOf(6)) as Obj).renewals, [{ out: null, time: null, waiting: null, signed: [now], passed: [] }]);
	assert.deepEqual((privacyExport(n, s, peerOf(13)) as Obj).renewals, [{ out: null, time: null, waiting: null, signed: [], passed: [now] }]);
	assert.deepEqual((privacyExport(n, s, peerOf(7)) as Obj).renewals, [{ out: null, time: null, waiting: now, signed: [], passed: [] }]);
	assert.equal(e.revocations, 1);
	for (const b of [5, 6, 7]) assert.equal(checkSchema(ADMIN_DESCRIBE["admin.privacy.export"]!["result"]!, privacyExport(n, s, peerOf(b))), undefined, `peer ${b}: the answer fits its description`);
	// a peer the node does not know: every part is there, and empty
	const other = privacyExport(n, s, peerOf(11)) as Obj;
	assert.deepEqual(other, { "peer-id": peerOf(11), tokens: [], log: [], "log-total": 0, connections: [], keys: [], invites: [], devices: [], reports: [], from: [], config: [], records: [], attempts: [], renewals: [], revocations: 0 });
});

test("the export names the exclusions left of renewals that no longer count (2.6)", async (t) => {
	const { n, s, now } = await filled(t);
	const from = [renewalMark(peerOf(13))];
	const thief = { root: createRoot(seed(29), "classic") };
	const take = (signer: RenewalSigner, at: number, by: Uint8Array[], out: Uint8Array[]) => {
		const m = makeRenewal(createKeyRing("test"), signer, at, { out });
		assert.equal(takeRenewal(n.keys.ring, m.entry, [m.key], now, () => ({ by })), "ok");
	};
	take(thief, now - 3000, from, [peerOf(21), peerOf(22)]);
	take(thief, now - 2000, from, [peerOf(23)]);
	take({ root: createRoot(seed(27), "classic") }, now - 1000, [], [thief.root.rootId]);
	const of = (id: Uint8Array) => (privacyExport(n, s, id) as Obj).renewals;
	assert.deepEqual(of(peerOf(13)), [{ out: null, time: null, waiting: null, signed: [], passed: [now, now - 2000, now - 3000] }]);
	assert.deepEqual(of(thief.root.rootId), [{ out: true, time: now - 1000, waiting: null, signed: [], passed: [] }]);
});

test("the deletion says what stays, and no other file names the peer (RF26)", async (t) => {
	const { dir, n, s, mine, refs } = await filled(t);
	const from = refs.map((r) => `held/${toHex(r)}.from`).sort();
	const stay = [...from, `${INVITE_DIR}/${INVITE_DEVICES_FILE}`, "node.json", KEY_TODO_FILE];
	assert.deepEqual(filesNaming(dir, peerOf(5)), [...stay, `tokens/${toHex(tokenRef(mine.token))}`]);
	const d = (await privacyDelete(n, s, peerOf(5))) as { deleted: Obj; retained: Obj };
	assert.deepEqual(d, {
		deleted: { tokens: 1, keys: 0, invites: 0, records: 1, attempts: 0 },
		retained: { log: 0, "log-until": null, revocations: 1, connections: 0, devices: 1, reports: 3, from: 2, config: 6, renewals: 1 },
	});
	assert.deepEqual(filesNaming(dir, peerOf(5)), stay);
	assert.equal(getAddressRecord(n.lookup.book, peerOf(5), Date.now()), undefined);
	const again = (await privacyDelete(n, s, peerOf(5))) as { deleted: Obj; retained: Obj };
	assert.deepEqual(again.deleted, { tokens: 0, keys: 0, invites: 0, records: 0, attempts: 0 });
	// the own record is no data about another peer: it stays for $lookup
	ownRecord(n.lookup, Date.now());
	assert.equal((privacyExport(n, s, n.identity.peerId) as Obj).records instanceof Array, true);
	assert.equal((((await privacyDelete(n, s, n.identity.peerId)) as Obj).deleted as Obj).records, 0);
	assert.notEqual(getAddressRecord(n.lookup.book, n.identity.peerId, Date.now()), undefined);
});

test("failed setups with their addresses are in both methods (RF26, 12.1)", async (t) => {
	const listen = "/ip4/127.0.0.1/tcp/0";
	const a = folder(t, 1, { listen: [listen], connect: { lookup: false } });
	const n = await runNode(join(a, "node.json"), { dialLoopback: true });
	t.after(() => n.close());
	const b = folder(t, 3, { connect: { lookup: false } });
	saveHeld(heldDir(join(b, "node.json")), await issueToken(root, { holder: peerOf(3), prefixes: ["admin."], expires: EXP }));
	const c = await runNode(join(b, "node.json"), { dialLoopback: true });
	t.after(() => c.close());
	const port = n.addresses[0]!.split(":").at(-1);
	await nodeConnect(c, peerOf(1), { addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`)] });
	const call = (m: string) => nodeCall(c, peerOf(1), m, [peerOf(5)]) as Promise<Obj>;
	// nothing listens on port 1
	await assert.rejects(nodeConnect(n, peerOf(5), { addrs: [parseMultiaddr("/ip4/127.0.0.1/tcp/1")] }));
	const [tried] = (await call("admin.privacy.export")).attempts as Obj[];
	assert.deepEqual({ ...tried }, { dial: 1, punch: 0, addresses: ["/ip4/127.0.0.1/tcp/1"] });
	assert.equal(((await call("admin.privacy.delete")).deleted as Obj).attempts, 1);
	assert.deepEqual((await call("admin.privacy.export")).attempts, []);
	assert.equal(((await call("admin.privacy.delete")).deleted as Obj).attempts, 0);
});

const CONN = "ends with the connection, which is under connections";
const COUNT = "counter of a limit by IP address, without a peer ID";
const APP = "belongs to the application, not to the node";
/**
 * Every place that writes files, and every map or set by text in the state of a node: where the
 * two methods have it, or why it is not theirs.
 */
const STORES: Record<string, string> = {
	"file access": "tokens/: tokens",
	"file admin": "node.json: config; access.datalog names only groups",
	"file audit-days": "audit/: log, by pseudonym",
	"file config-load": "node.seed: the node itself",
	"file dht-cache": "dht.cache: dht",
	"file invite-devices": "invites/devices: devices, reports",
	"file invite-records": "invites/<id>: invites",
	"file invites": "invites/root.seed: the node itself",
	"file node": "held/: the own tokens; <ref>.from: from",
	"file renewals": "renewals.key, renewals.todo: renewals",
	"file revocations": "revocations/: revocations; roots/<id>.pq: keys of roots",
	"access.entries": "tokens",
	"access.conns": CONN,
	"access.known": "from invites/devices and held/<ref>.from: devices, from",
	"access.changed": "from invites/<id>: invites",
	"addrrecord.entries": "records",
	"authorizer.revoked": "revocations",
	"authorizer.peers": "the presented ones of tokens, until the connection ends",
	"authorizer.cache": "decisions, at most 1 min",
	"authorizer.groupCache": "decisions, at most 1 min",
	"authorizer.busy": "counter of checks that took too long or cost much, at most 1 min",
	"authorizer.rights": "from access.datalog: groups and their methods, no peer",
	"authorizer.methods": "methods in authorizer.rights",
	"connmgr.states": CONN,
	"connmgr.backoff": "attempts",
	"connmgr.hints": "attempts",
	"connmgr.joins": "a running setup, at most 15 s",
	"connmgr.keep": "from connect.keep: config",
	"connmgr.tickets": "from peers and connect.keep: config",
	"connmgr.punchWaits": "attempts",
	"connmgr.punching": CONN,
	"connmgr.punchTimers": "timers of kept peers: config",
	"dht-check.failed": "dht-verify",
	"dht-check.sources": COUNT,
	"dht-guard.counts": COUNT,
	"dht-guard.nets": "networks of the requests of the last 2 min",
	"dht-service.open": "own requests, at most seconds",
	"dht-service.pings": "own requests, at most seconds",
	"dht-service.later": "own requests that wait for seconds, deleted with the contact",
	"dht-service.asked": "addresses asked, without a peer ID, 5 min",
	"dht-service.silent": "IDs of contacts, deleted with the contact",
	"dht-store.entries": "entries for others: the node cannot tell whose they are",
	"dht-store.sources": COUNT,
	"dht-verify.peers": "dht-verify; its tokens are under tokens until the connection ends",
	"dht-verify.open": "checks that wait or run, at most minutes",
	"dht-verify.ended": "peers that dht.cache drops, at most until its next check",
	"dial-limits.perIp": COUNT,
	"discover.seen": "one search",
	"discover.quiet": "peer ID and time of an mDNS question, 10 min",
	"distribute.measured": APP,
	"distribute.turns": APP,
	"distribute.dialed": APP,
	"distribute.dialing": APP,
	"held-watch.ends": "token-refs of the own tokens in held/: from",
	"guests.n": COUNT,
	"guests.open": CONN,
	"invite-confirm.waiting": "a redemption that waits for a person, at most 110 s",
	"invite-confirm.locks": "running calls",
	"invite-redeem.fails": COUNT,
	"invite-redeem.shares": "counter per relay, no address",
	"limits.perIp": CONN,
	"limits.perPeer": CONN,
	"limits.rate": COUNT,
	"limits.keyFetches": COUNT,
	"key-trust.named": "node.json: config",
	"lookup.conns": CONN,
	"mainline-service.open": "own requests to nodes of Mainline, at most seconds, without a peer ID",
	"manifest.entries": CONN,
	"nat.last": "addresses of a caller that were dialed back, for a limit of 1 min",
	"netchange.mdnsQuiet": "the same as discover.quiet",
	"pool.conns": CONN,
	"pool.dialing": "a running setup, at most 15 s",
	"pq.keys": "keys",
	"punch.calls": "times of calls per peer, for a limit of 1 min",
	"punch.pending": "a running hole punching, at most 10 s",
	"punch.waiters": "a running hole punching, at most 10 s",
	"reach.peers": "helpers of the running check, at most seconds",
	"renewals.keys": "the keys of the network",
	"revocations.asked": "who was asked for revocations lately, at most two intervals (30 min)",
	"revocations.roots": "revocations",
	"rpc.own": "the own tokens",
	"rpc.shown": "refs of the own tokens presented over this connection",
	"websocket.headers": "one request",
};

test("a new store belongs into both methods (SPEC 13.4)", () => {
	const src = import.meta.dirname;
	const found = new Set<string>();
	for (const file of readdirSync(src).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
		const name = basename(file, ".ts");
		for (const line of readFileSync(join(src, file), "utf8").split("\n")) {
			if (/\b(writeFile|appendFile|writeFileSync|appendFileSync|createWriteStream)\(/.test(line)) found.add(`file ${name}`);
			// fields of types, not parameters, local variables or comments
			if (/\bfunction\b|^\s*(export )?(const|let) |^\s*(\*|\/\/)/.test(line)) continue;
			for (const m of line.matchAll(/(\w+)\??: (?:Map|Set)<(?:string|PeerId)\b/g)) found.add(`${name}.${m[1]}`);
		}
	}
	assert.deepEqual(
		[...found].filter((x) => !(x in STORES)),
		[],
		"new store: if it keeps a peer ID or an IP address, it belongs into admin.privacy.export and .delete and into SPEC 13.1, 13.3 and 13.4 (also in Go and Rust); then enter it in STORES with the reason",
	);
	assert.deepEqual(Object.keys(STORES).filter((x) => !found.has(x)), [], "gone from the code: take it out of STORES");
});
