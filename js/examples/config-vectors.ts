/**
 * Generates vectors/config.json: cases for node.json and access.datalog (PLANUNG 3.2).
 * Go and Rust must report the same errors (path and code) or the same complete
 * configuration.
 *
 *   node examples/config-vectors.ts ../spec/vectors/config.json
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessCode, checkNodeConfig, type ConfigError, createIdentity, createRoot, loadNodeConfig, parseAccess, parseMultiaddr, peerIdText, rootIdText, ticketText } from "../src/main.ts";

const pq7 = rootIdText(createRoot(new Uint8Array(32).fill(7), "pq").rootId);
const pq9 = rootIdText(createRoot(new Uint8Array(32).fill(9), "pq").rootId);
const classic7 = rootIdText(createRoot(new Uint8Array(32).fill(7), "classic").rootId);
const min = { v: 1, seed: "node.seed", appKey: "my-network" };
const relayId = peerIdText(createIdentity(new Uint8Array(32).fill(5), "classic").peerId);
// kept peers (PLANUNG VM9): peer IDs in text form and a ticket with one address
const keepId = (b: number) => peerIdText(createIdentity(new Uint8Array(32).fill(b), "classic").peerId);
const keepTicket = ticketText({ peerId: createIdentity(new Uint8Array(32).fill(6), "classic").peerId, addrs: [parseMultiaddr("/ip4/192.0.2.6/tcp/4100")] });
const relayA = `/dns4/relay.example.org/tcp/443/alg-relay/${relayId}`;
const relayB = `/ip4/192.0.2.7/tcp/4100/alg-relay/${relayId}`;
// start contacts of the own DHT (PLANUNG DH17)
const dhtId = keepId(8);
const dhtContacts = (n: number) => Array.from({ length: n }, (_, i) => `/ip4/203.0.113.7/udp/${4100 + i}`);

const nodeCases: Array<[string, unknown]> = [
	["minimal", min],
	["complete", { ...min, profile: "pq", listen: ["/ip4/0.0.0.0/tcp/4100", "/ip6/::/tcp/4100", "/dns4/node.example.org/tcp/443"], roots: [pq7, pq9], mode: "open", access: "access.datalog", limits: { tokenSize: 8192, idleTimeoutS: 0, handlerTimeoutS: 0, datalogTimeMs: 10 }, metadata: 0, local: "admin.sock", adminRemote: true, mdns: false, pkarr: ["https://relay.example.org", "http://127.0.0.1:6881/"], announce: ["/dns4/node.example.org/tcp/443", "/ip6/2001:db8::1/tcp/4100"] }],
	["classic with both kinds of roots", { ...min, profile: "classic", roots: [classic7, pq7] }],
	["root in upper case becomes lower case", { ...min, roots: [pq7.toUpperCase()] }],
	["1.0 and 1e3 are integers", '{"v": 1.0, "seed": "node.seed", "appKey": "my-network", "limits": {"connections": 1e3, "handshakes": 6.4e1}}'],
	["access null", { ...min, access: null }],
	["IPv6 with IPv4 at the end", { ...min, listen: ["/ip6/::ffff:10.0.0.1/tcp/0", "/ip6/fe80:0:0:0:0:0:0:1/tcp/65535"] }],
	["not an object", [1, 2]],
	["empty object", {}],
	["wrong version", { ...min, v: 2 }],
	["version as string", { ...min, v: "1" }],
	["unknown keys", { ...min, friends: [], limit: {} }],
	["empty seed path", { ...min, seed: "" }],
	["appKey empty", { ...min, appKey: "" }],
	["appKey too long", { ...min, appKey: "ä".repeat(129) }],
	["appKeyFile instead of appKey (AK3)", { v: 1, seed: "node.seed", appKeyFile: "app.key" }],
	["appKeyFile and appKey", { ...min, appKeyFile: "app.key" }],
	["neither appKey nor appKeyFile", { v: 1, seed: "node.seed" }],
	["appKeyFile empty", { v: 1, seed: "node.seed", appKeyFile: "" }],
	["appKeyFile not a string", { v: 1, seed: "node.seed", appKeyFile: ["app.key"] }],
	["appKeyFile null", { ...min, appKeyFile: null }],
	["appKeyFile and an empty appKey", { ...min, appKey: "", appKeyFile: "app.key" }],
	["wrong profile", { ...min, profile: "PQ" }],
	["wrong mode", { ...min, mode: "public" }],
	["listen not an array", { ...min, listen: "/ip4/0.0.0.0/tcp/1" }],
	["announce null", { ...min, announce: null }],
	["announce empty", { ...min, announce: [] }],
	["announce not an array", { ...min, announce: "/ip4/1.2.3.4/tcp/1" }],
	["announce bad and duplicate", { ...min, announce: ["/ip4/1.2.3.4/tcp/1", "/ip4/1.2.3.4/tcp/1", "/ip4/1.2.3/tcp/1", 7, "/unix/tmp/x.sock"] }],
	["announce too many", { ...min, announce: Array.from({ length: 17 }, (_, i) => `/ip4/1.2.3.4/tcp/${i + 1}`) }],
	["bad addresses", { ...min, listen: ["/ip4/1.2.3/tcp/1", "/ip4/01.2.3.4/tcp/1", "/ip4/1.2.3.4/tcp/65536", "/ip4/1.2.3.4/udp/1", "/ip6/fe80::1%eth0/tcp/1", "/ip6/1::2::3/tcp/1", "/dns/-x.example/tcp/1", "/ip4/1.2.3.4/tcp/01", "ip4/1.2.3.4/tcp/1", 4100] }],
	["roots: broken, duplicate, classic in profile pq", { ...min, roots: ["bxyz", pq7, pq7, classic7, "b" + "a".repeat(55)] }],
	// The form {id, groups} of 4c.2 is gone (PLANUNG ZB1): "groups" is an unknown key.
	["roots: earlier form {id, groups} (ZB1)", { ...min, roots: [{ id: pq9, groups: ["chat"] }] }],
	["roots not a list", { ...min, roots: { id: pq7, scope: { groups: ["a"] } } }],
	["invitations (EL4)", { ...min, invite: { groups: ["chat", "team.a/b:c-d_e"], confirm: true } }],
	["invitations without confirm", { ...min, invite: { groups: ["chat"] } }],
	["invite null", { ...min, invite: null }],
	["invite: errors", { ...min, invite: { groups: ["a", "a", "", 3], confirm: "yes", extra: 1 } }],
	["invite: no groups", { ...min, invite: { confirm: false } }],
	["invite: 17 groups", { ...min, invite: { groups: Array.from({ length: 17 }, (_, i) => `g${i}`) } }],
	["invite not an object", { ...min, invite: ["chat"] }],
	["limits wrong", { ...min, limits: { tokenSize: 100, tokenBlocks: 2.5, datalogTimeMs: "5", unbekannt: 1, connections: true, idleTimeoutS: -1, handlerTimeoutS: 86_401 } }],
	["limits not an object", { ...min, limits: [] }],
	["dial limits", { ...min, limits: { dials: 1, dialsPerIp: 1000, keyFetchesPerIp: 10_000 } }],
	["dial limits out of range", { ...min, limits: { dials: 0, dialsPerIp: 1001, keyFetchesPerIp: 0 } }],
	["dial limits wrong", { ...min, limits: { dials: 257, dialsPerIp: "10", keyFetchesPerIp: 10_001 } }],
	["dial limits at the other end", { ...min, limits: { dials: 256, dialsPerIp: 1, keyFetchesPerIp: 1 } }],
	["access wrong type and empty", { ...min, access: 5 }],
	["access empty", { ...min, access: "" }],
	["adminRemote not a bool", { ...min, adminRemote: "ja" }],
	["roots with scope (BR1)", { ...min, roots: [pq7, { id: pq9.toUpperCase(), scope: { prefixes: ["compute.", "admin.status"], groups: ["org:partner", "zone:ch"] } }] }],
	["roots: object without scope is unrestricted", { ...min, roots: [{ id: pq7 }, { id: pq9, scope: null }] }],
	["roots: scope with groups only", { ...min, roots: [{ id: pq7, scope: { groups: ["org:partner"] } }] }],
	["roots: scope with empty lists", { ...min, roots: [{ id: pq7, scope: { prefixes: [], groups: [] } }] }],
	["roots: scope with prefix \"\"", { ...min, roots: [{ id: pq7, scope: { prefixes: [""] } }] }],
	["roots: same ID as text and object", { ...min, roots: [pq7, { id: pq7.toUpperCase(), scope: { prefixes: ["a."] } }] }],
	["roots: unknown keys", { ...min, roots: [{ id: pq7, admit: false, scope: { prefixes: ["a."], maxDays: 7 } }] }],
	["roots: wrong names in scope", { ...min, roots: [{ id: pq7, scope: { prefixes: ["a b", "a.", "a.", 5], groups: ["", "zone:ch", "grüße"] } }] }],
	["roots: 33 prefixes", { ...min, roots: [{ id: pq7, scope: { prefixes: Array.from({ length: 33 }, (_, i) => `p${i}.`), groups: [] } }] }],
	["roots: entry and scope of wrong type", { ...min, roots: [5, { id: pq7, scope: ["a."] }, { id: pq9, scope: { prefixes: "a.", groups: {} } }] }],
	["roots: id missing, wrong or of profile classic", { ...min, roots: [{ scope: { prefixes: [] } }, { id: 7 }, { id: "bxyz" }, { id: classic7 }] }],
	["trustGroupsFrom (4e.6, GZ6)", { ...min, roots: [pq7, pq9], trustGroupsFrom: [pq9.toUpperCase()] }],
	["trustGroupsFrom empty: no root confirms groups", { ...min, trustGroupsFrom: [] }],
	["trustGroupsFrom null", { ...min, trustGroupsFrom: null }],
	["trustGroupsFrom with a root that is not trusted", { ...min, roots: [pq7], trustGroupsFrom: [pq9] }],
	["trustGroupsFrom not a list", { ...min, trustGroupsFrom: pq7 }],
	["trustGroupsFrom broken, duplicate, classic in profile pq", { ...min, trustGroupsFrom: ["bxyz", pq7, pq7, classic7, 5] }],
	["mdns not a bool or object", { ...min, mdns: 1 }],
	// mDNS (PLANUNG VM22): off by default, true = answer and ask, object with missing parts false
	["mdns on", { ...min, mdns: true }],
	["mdns off", { ...min, mdns: false }],
	["mdns only answer", { ...min, mdns: { answer: true } }],
	["mdns only ask", { ...min, mdns: { ask: true } }],
	["mdns both parts", { ...min, mdns: { answer: true, ask: false } }],
	["mdns parts wrong", { ...min, mdns: { ask: "ja", announce: true } }],
	["mdns as list", { ...min, mdns: [true] }],
	["mdns ask at level 2", { ...min, metadata: 2, mdns: { ask: true } }],
	["mdns true at level 2", { ...min, metadata: 2, mdns: true }],
	["mdns answer at level 2", { ...min, metadata: 2, mdns: { answer: true } }],
	["mdns empty object", { ...min, mdns: {} }],
	["mdns null", { ...min, mdns: null }],
	// sources of the connection manager (PLANUNG 71): true, false or an object, missing parts true
	["connect off", { ...min, connect: false }],
	["connect on", { ...min, connect: true }],
	["connect parts", { ...min, connect: { pkarr: false } }],
	["connect all parts", { ...min, connect: { pkarr: false, lookup: false } }],
	["connect parts wrong", { ...min, connect: { lookup: 1, dht: true } }],
	["connect not a bool or object", { ...min, connect: "ja" }],
	["connect empty object", { ...min, connect: {} }],
	["connect null", { ...min, connect: null }],
	["connect as list", { ...min, connect: [true] }],
	["connect at level 2 stays as given", { ...min, metadata: 2, connect: { lookup: false } }],
	// kept peers (PLANUNG VM9): peer ID or ticket, at most 16, no peer twice
	["connect keep", { ...min, connect: { keep: [keepId(8), keepTicket] } }],
	// hole punching by itself (PLANUNG VM7)
	["connect punch off", { ...min, connect: { punch: false } }],
	["connect punch wrong", { ...min, connect: { punch: "nein" } }],
	["connect keep empty", { ...min, connect: { keep: [] } }],
	["connect keep not a list", { ...min, connect: { keep: keepId(8) } }],
	["connect keep entries wrong", { ...min, connect: { keep: [8, "no-peer", "alg1xyz", ""] } }],
	["connect keep twice", { ...min, connect: { keep: [keepId(8), keepId(9), keepId(8)] } }],
	["connect keep ticket and peer ID twice", { ...min, connect: { keep: [keepTicket, keepId(6)] } }],
	["connect keep too many", { ...min, connect: { keep: Array.from({ length: 17 }, (_, i) => keepId(20 + i)) } }],
	["connect keep sixteen", { ...min, connect: { keep: Array.from({ length: 16 }, (_, i) => keepId(20 + i)) } }],
	["connect keep in upper case is the same peer", { ...min, connect: { keep: [keepId(8).toUpperCase(), keepId(8)] } }],
	// other nodes by name (11.4, PLANUNG PF5): peer ID or ticket, at most 64
	["peers", { ...min, peers: { splat: keepTicket, "a.b_C-9": keepId(8) } }],
	["peers empty", { ...min, peers: {} }],
	["peers null", { ...min, peers: null }],
	["peers as list", { ...min, peers: [keepId(8)] }],
	["peers entries wrong", { ...min, peers: { a: 8, b: "no-peer", c: "alg1xyz", d: "", e: null } }],
	["peers names wrong", { ...min, peers: { "": keepId(8), "a b": keepId(8), "grün": keepId(8), "a/b": 8, ["x".repeat(65)]: keepId(8) } }],
	["peers with the longest name", { ...min, peers: { ["x".repeat(64)]: keepId(8) } }],
	["peers two names for one peer", { ...min, peers: { a: keepId(6), b: keepTicket } }],
	["peers names that JavaScript objects have", `{"v": 1, "seed": "node.seed", "appKey": "my-network", "peers": {"__proto__": "${keepId(8)}", "constructor": "${keepId(9)}"}}`],
	["peers too many", { ...min, peers: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, keepId(8)])) }],
	["peers sixty-four", { ...min, peers: Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`p${i}`, keepId(8)])) }],
	["holds", { ...min, limits: { holds: 0 } }],
	["holds out of range", { ...min, limits: { holds: 65_537 } }],
	["holds at the upper end", { ...min, limits: { holds: 65_536 } }],
	["holds wrong", { ...min, limits: { holds: true } }],
	["holds negative", { ...min, limits: { holds: -1 } }],
	["DHT limits", { ...min, limits: { dhtRequestsPerIp: 1, dhtStoresPerIp: 10_000, dhtEntries: 0 } }],
	["DHT limits at the other end", { ...min, limits: { dhtRequestsPerIp: 10_000, dhtStoresPerIp: 1, dhtEntries: 1_000_000 } }],
	["DHT limits out of range", { ...min, limits: { dhtRequestsPerIp: 0, dhtStoresPerIp: 0, dhtEntries: 1_000_001 } }],
	["DHT limits wrong", { ...min, limits: { dhtRequestsPerIp: 10_001, dhtStoresPerIp: 10_001, dhtEntries: -1 } }],
	["pkarr not a list", { ...min, pkarr: true }],
	["pkarr not a URL", { ...min, pkarr: ["ftp://relay.example.org", "relay.example.org", "http://", "http:///pfad", "https://a b", "https://relay.example.org/?x", 7] }],
	["pkarr duplicate", { ...min, pkarr: ["https://relay.example.org", "https://relay.example.org"] }],
	["pkarr too many", { ...min, pkarr: Array.from({ length: 9 }, (_, i) => `https://r${i}.example.org`) }],
	["pkarr at level 2", { ...min, metadata: 2, pkarr: ["https://relay.example.org"] }],
	["pkarr empty at level 2", { ...min, metadata: 2, pkarr: [] }],
	["dht off", { ...min, dht: false }],
	["dht on", { ...min, dht: true }],
	["dht empty object means on", { ...min, dht: {} }],
	["dht all entries", { ...min, dht: { mode: "server", port: 4101, bootstrap: ["/ip4/203.0.113.7/udp/4100", `/ip6/2001:db8::7/udp/4100/alg-dht/${dhtId}`, "/dns4/dht.example.org/udp/1"], scope: "lan", verify: true, paths: 4, perSubnet: 0 } }],
	["dht client, largest values", { ...min, dht: { mode: "client", port: 65535, scope: "public", paths: 1, perSubnet: 20 } }],
	["dht port null", { ...min, dht: { port: null, bootstrap: [] } }],
	["dht 16 start contacts", { ...min, dht: { bootstrap: dhtContacts(16) } }],
	["dht off at level 2", { ...min, metadata: 2, dht: false }],
	["dht on at level 2", { ...min, metadata: 2, dht: true }],
	["dht as object at level 2", { ...min, metadata: 2, dht: { mode: "client" } }],
	["dht null", { ...min, dht: null }],
	["dht as text", { ...min, dht: "on" }],
	["dht as list", { ...min, dht: [] }],
	["dht as number", { ...min, dht: 1 }],
	["dht unknown entries", { ...min, dht: { on: true, k: 20, Mode: "auto" } }],
	["dht wrong types", { ...min, dht: { mode: 1, port: "4100", bootstrap: "/ip4/203.0.113.7/udp/4100", scope: null, verify: 1, paths: "2", perSubnet: true } }],
	["dht unknown mode and scope", { ...min, dht: { mode: "Server", scope: "private" } }],
	["dht numbers too small", { ...min, dht: { port: 0, paths: 0, perSubnet: -1 } }],
	["dht numbers too large", { ...min, dht: { port: 65536, paths: 5, perSubnet: 21 } }],
	["dht start contacts wrong", { ...min, dht: { bootstrap: ["/ip4/203.0.113.7/tcp/4100", "/ip4/203.0.113.7/udp/0", "/ip4/203.0.113.7", "/udp/4100", "/ip4/203.0.113.7/udp/4100/tcp/1", "/ip4/203.0.113.7/udp/4100/alg-dht/x", `/ip4/203.0.113.7/tcp/4100/alg-dht/${dhtId}`, "203.0.113.7:4100", "", 7] } }],
	["dht start contact twice", { ...min, dht: { bootstrap: ["/ip6/2001:db8::7/udp/4100", "/ip6/2001:DB8:0::7/udp/4100"] } }],
	["dht 17 start contacts", { ...min, dht: { bootstrap: ["/ip4/203.0.113.7/udp/4100", "/ip4/203.0.113.7/udp/4101", "/ip4/203.0.113.7/udp/4102", "/ip4/203.0.113.7/udp/4103", "/ip4/203.0.113.7/udp/4104", "/ip4/203.0.113.7/udp/4105", "/ip4/203.0.113.7/udp/4106", "/ip4/203.0.113.7/udp/4107", "/ip4/203.0.113.7/udp/4108", "/ip4/203.0.113.7/udp/4109", "/ip4/203.0.113.7/udp/4110", "/ip4/203.0.113.7/udp/4111", "/ip4/203.0.113.7/udp/4112", "/ip4/203.0.113.7/udp/4113", "/ip4/203.0.113.7/udp/4114", "/ip4/203.0.113.7/udp/4115", "/ip4/203.0.113.7/udp/4200"] } }],
	["mainline off", { ...min, mainline: false }],
	["mainline on", { ...min, mainline: true }],
	["mainline empty object means on", { ...min, mainline: {} }],
	["mainline all entries", { ...min, mainline: { bootstrap: ["dht.example.org:6881", "203.0.113.7:1", "localhost:65535"], port: 6881 } }],
	["mainline port null, no start contacts", { ...min, mainline: { port: null, bootstrap: [] } }],
	["mainline 8 start contacts", { ...min, mainline: { bootstrap: Array.from({ length: 8 }, (_, i) => `203.0.113.7:${6881 + i}`) } }],
	["mainline 9 start contacts", { ...min, mainline: { bootstrap: Array.from({ length: 9 }, (_, i) => `203.0.113.7:${6881 + i}`) } }],
	["mainline next to pkarr and dht", { ...min, mainline: true, pkarr: ["https://relay.example.org"], dht: true }],
	["mainline off at level 2", { ...min, metadata: 2, mainline: false }],
	["mainline on at level 2", { ...min, metadata: 2, mainline: true }],
	["mainline as object at level 2", { ...min, metadata: 2, mainline: { port: 6881 } }],
	["mainline null", { ...min, mainline: null }],
	["mainline as text", { ...min, mainline: "on" }],
	["mainline as list", { ...min, mainline: [] }],
	["mainline as number", { ...min, mainline: 1 }],
	["mainline unknown entries", { ...min, mainline: { on: true, Port: 1, mode: "server" } }],
	["mainline wrong types", { ...min, mainline: { bootstrap: "dht.example.org:6881", port: "6881" } }],
	["mainline port too small", { ...min, mainline: { port: 0 } }],
	["mainline port too large", { ...min, mainline: { port: 65536 } }],
	["mainline port not an integer", { ...min, mainline: { port: 1.5 } }],
	["mainline start contacts wrong", { ...min, mainline: { bootstrap: ["dht.example.org", "dht.example.org:", ":6881", "dht.example.org:0", "dht.example.org:65536", "dht.example.org:06881", "[2001:db8::7]:6881", "2001:db8::7:6881", "203.0.113.256:6881", "/ip4/203.0.113.7/udp/6881", "udp://dht.example.org:6881", "a b:6881", "", 7] } }],
	["log empty object means the defaults", { ...min, log: {} }],
	["log both periods", { ...min, log: { keepDays: 365, ipDays: 30 } }],
	["log smallest values", { ...min, log: { keepDays: 1, ipDays: 0 } }],
	["log largest values", { ...min, log: { keepDays: 730, ipDays: 730 } }],
	["log ipDays missing", { ...min, log: { keepDays: 90 } }],
	["log ipDays missing, keepDays below 7", { ...min, log: { keepDays: 3 } }],
	["log keepDays missing", { ...min, log: { ipDays: 30 } }],
	["log ipDays larger than keepDays", { ...min, log: { keepDays: 30, ipDays: 31 } }],
	["log ipDays larger than the default of keepDays", { ...min, log: { ipDays: 31 } }],
	["log accesses on", { ...min, log: { access: true } }],
	["log accesses off, with periods", { ...min, log: { keepDays: 90, ipDays: 0, access: false } }],
	["log accesses wrong type", { ...min, log: { access: "yes", keepDays: 0 } }],
	["log accesses null", { ...min, log: { access: null } }],
	["log values too small", { ...min, log: { keepDays: 0, ipDays: -1 } }],
	["log values too large", { ...min, log: { keepDays: 731, ipDays: 731 } }],
	["log wrong keepDays, no conflict on top", { ...min, log: { keepDays: 0, ipDays: 31 } }],
	["log wrong types", { ...min, log: { keepDays: "30", ipDays: 1.5 } }],
	["log unknown entries", { ...min, log: { days: 30, keepdays: 30 } }],
	["log null", { ...min, log: null }],
	["log as bool", { ...min, log: false }],
	["log as list", { ...min, log: [] }],
	["mainline start contact twice", { ...min, mainline: { bootstrap: ["dht.example.org:6881", "dht.example.org:6882", "dht.example.org:6881"] } }],
	["dht start contact in announce", { ...min, announce: ["/ip4/203.0.113.7/udp/4100", `/ip4/203.0.113.7/udp/4100/alg-dht/${dhtId}`], dht: true }],
	["metadata 0", { ...min, metadata: 0 }],
	["metadata too large", { ...min, metadata: 3 }],
	["metadata not an integer", { ...min, metadata: 1.5 }],
	["metadata as string", { ...min, metadata: "1" }],
	["local disabled", { ...min, local: false }],
	["local null", { ...min, local: null }],
	["local true", { ...min, local: true }],
	["local empty", { ...min, local: "" }],
	["local as number", { ...min, local: 4100 }],
	["load and hw (13.5)", { ...min, load: true, hw: { cpu: { cores: 8, score: 200 }, ram: 32768, gpu: [{ vram: 12288, score: 400, api: ["cuda", "vulkan"] }], net: { up: 50000, down: 100000 } } }],
	["load false, hw null", { ...min, load: false, hw: null }],
	["load not a bool", { ...min, load: "ja" }],
	["nat off (13.2)", { ...min, nat: false }],
	["nat not a bool or object", { ...min, nat: 1 }],
	["nat parts (Y1)", { ...min, nat: { punch: false } }],
	["nat all parts", { ...min, nat: { observe: false, dialback: true, punch: false } }],
	["nat parts wrong (Y4)", { ...min, nat: { punch: "nein", upnp: true } }],
	["nat as list", { ...min, nat: [true] }],
	["portMapping on (13.2, D7)", { ...min, portMapping: true }],
	["portMapping not a bool", { ...min, portMapping: "yes" }],
	["relay serve (13.3)", { ...min, relay: { serve: true } }],
	["relay wrong", { ...min, relay: { serve: "ja", use: [] } }],
	["relay guests (RF1)", { ...min, relay: { serve: true, guests: true } }],
	["relay guests off without serve", { ...min, relay: { guests: false } }],
	["relay guests without serve", { ...min, relay: { guests: true } }],
	["relay guests wrong", { ...min, relay: { serve: true, guests: 1 } }],
	["relay use (4b.4)", { ...min, relay: { serve: true, use: [relayA, relayB] } }],
	["relay use wrong", { ...min, relay: { use: [relayA, relayA, "/ip4/192.0.2.7/tcp/4100", `/unix/x/alg-relay/${relayId}`, 7] } }],
	["relay use too many", { ...min, relay: { use: [relayA, relayB, relayA.replace("443", "444"), relayA.replace("443", "445"), relayA.replace("443", "446")] } }],
	["relay use not a list", { ...min, relay: { use: relayA } }],
	["hw not an object", { ...min, hw: [1] }],
	["hw with unknown keys", { ...min, hw: { cpu: { cores: 4, smt: true }, disk: 512, gpu: [{ vram: 1, score: 100, api: [], model: "x" }], net: { up: 1, down: 2, mtu: 1500 } } }],
	["hw score not 25 times a power of two", { ...min, hw: { cpu: { score: 150 } } }],
	["hw net without down", { ...min, hw: { net: { up: 1000 } } }],
	["hw ram negative", { ...min, hw: { ram: -1 } }],
	["listen with WebSocket (3.1)", { ...min, listen: ["/ip4/0.0.0.0/tcp/4100", "/ip4/0.0.0.0/tcp/4101/ws", "/ip6/::/tcp/443/tls/ws/http-path/alligator", "/dns/node.example.org/tcp/8443/wss"], ws: { tls: { cert: "tls/cert.pem", key: "tls/key.pem" } } }],
	["listen /tls/ws without ws.tls", { ...min, listen: ["/ip4/0.0.0.0/tcp/80/ws", "/ip4/0.0.0.0/tcp/443/tls/ws", "/ip4/0.0.0.0/tcp/444/wss/http-path/a"] }],
	["listen WebSocket wrong", { ...min, listen: ["/ip4/0.0.0.0/tcp/1/tls", "/ip4/0.0.0.0/ws", "/ip4/0.0.0.0/tcp/1/ws/http-path/%2Fa", `/ip4/0.0.0.0/tcp/1/ws/alg-relay/${relayId}`, "/unix/tmp/x/ws"] }],
	["ws complete", { ...min, ws: { origins: ["https://app.example.org", "http://localhost:5173", "http://127.0.0.1:8080", "https://[::1]:8443"], trustedProxies: ["127.0.0.1", "10.0.0.0/8", "::1", "fd00::/8"], tls: { cert: "cert.pem", key: "key.pem" } } }],
	["ws all origins", { ...min, ws: { origins: ["*"] } }],
	["ws null", { ...min, ws: null }],
	["ws empty object", { ...min, ws: {} }],
	["ws not an object", { ...min, ws: ["*"] }],
	["ws unknown key", { ...min, ws: { origin: [] } }],
	["ws origins wrong", { ...min, ws: { origins: ["https://app.example.org/", "ftp://a.example.org", "app.example.org", "https://a.example.org:0", "https://a.example.org:080", "https://a b", "https://-a.example", "https://a.example.org?x", "https://", "*", 7, "https://app.example.org:443/x"] } }],
	["ws origins duplicate", { ...min, ws: { origins: ["https://app.example.org", "https://app.example.org"] } }],
	["ws origins too many", { ...min, ws: { origins: Array.from({ length: 65 }, (_, i) => `https://a${i}.example.org`) } }],
	["ws origins not a list", { ...min, ws: { origins: "*" } }],
	["ws trustedProxies wrong", { ...min, ws: { trustedProxies: ["10.0.0.0/33", "::/129", "10.0.0.0/08", "10.0.0", "proxy.example.org", "fe80::1%eth0", "10.0.0.0/8/8", "", 1] } }],
	["ws trustedProxies duplicate and too many", { ...min, ws: { trustedProxies: [...Array.from({ length: 16 }, (_, i) => `10.0.0.${i}`), "10.0.0.0"] } }],
	["ws tls wrong", { ...min, ws: { tls: { cert: "", chain: "x" } } }],
	["ws tls not an object", { ...min, ws: { tls: "cert.pem" } }],
	["ws tls key not a string", { ...min, ws: { tls: { cert: "c.pem", key: 1 } } }],
	["proxy (3.1)", { ...min, proxy: "http://proxy.example.org:3128" }],
	["proxy IP", { ...min, proxy: "http://[2001:db8::1]:8080" }],
	["proxy false", { ...min, proxy: false }],
	["proxy null", { ...min, proxy: null }],
	["proxy true", { ...min, proxy: true }],
	["proxy https", { ...min, proxy: "https://proxy.example.org:3128" }],
	["proxy without port", { ...min, proxy: "http://proxy.example.org" }],
	["proxy with path", { ...min, proxy: "http://proxy.example.org:3128/" }],
	["proxy with user", { ...min, proxy: "http://user:pw@proxy.example.org:3128" }],
	["relay use over WebSocket", { ...min, relay: { use: [`/dns/relay.example.org/tcp/443/tls/ws/alg-relay/${relayId}`, `/ip4/192.0.2.7/tcp/80/ws/http-path/relay/alg-relay/${relayId}`] } }],
];

// Content of the file under "appKeyFile" (AK3): text, or bytes as hex; undefined = there is no file.
const KEY = "k7m2x5qa3vtd6hn4wpzc2ryjbe"; // the form of AK2, 26 characters of base32
const keyFileCases: Array<[string, { text: string } | { hex: string } | undefined]> = [
	["no line end", { text: KEY }],
	["line end at the end", { text: `${KEY}\n` }],
	["line end of Windows", { text: `${KEY}\r\n` }],
	["a chosen key with a space and an accented letter", { text: "my café network\n" }],
	["256 bytes", { text: "ä".repeat(128) }],
	["257 bytes", { text: `${"ä".repeat(128)}x` }],
	["file missing", undefined],
	["file empty", { text: "" }],
	["only a line end", { text: "\n" }],
	["two line ends", { text: `${KEY}\n\n` }],
	["two lines", { text: `${KEY}\n${KEY}\n` }],
	["carriage return without a line feed", { text: `${KEY}\r` }],
	["space at the end", { text: `${KEY} \n` }],
	["space at the start", { text: ` ${KEY}` }],
	["tab inside", { text: "my\tnet" }],
	["byte order mark", { hex: `efbbbf${Buffer.from(KEY).toString("hex")}` }],
	["not UTF-8", { hex: "ff66" }],
	["UTF-16 as written by the old PowerShell", { hex: `fffe${Buffer.from("net\r\n", "utf16le").toString("hex")}` }],
];

const keyDir = mkdtempSync(join(tmpdir(), "alligator-vectors-"));
const keyFiles: object[] = [];
for (const [name, file] of keyFileCases) {
	writeFileSync(join(keyDir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKeyFile: "app.key" }));
	writeFileSync(join(keyDir, "node.seed"), "07".repeat(32));
	rmSync(join(keyDir, "app.key"), { force: true });
	if (file) writeFileSync(join(keyDir, "app.key"), "hex" in file ? Buffer.from(file.hex, "hex") : file.text);
	const r = await loadNodeConfig(join(keyDir, "node.json")).then((n) => ({ key: n.config.appKey }), (e: ConfigError) => ({ issue: [e.issues[0]!.path, e.issues[0]!.code] }));
	keyFiles.push({ name, ...(file ?? { missing: true }), ...r });
}
rmSync(keyDir, { recursive: true });

const accessCases: Array<[string, string]> = [
	["empty", ""],
	["example from SPEC 8.9", 'group_prefix("admins", "contacts.");\ngroup_right("admins", "lb.addrs");\n'],
	["comments and whitespace", '// Admins\r\n  group_right ( "admins" ,"echo" ) ; // Echo\n\n\tgroup_prefix("all", "");'],
	["slash and colon in the name", 'group_right("ops", "a/b:c-d_e.f");'],
	["other fact", 'right("echo");'],
	["rule", 'group_right($g, "x") <- group($g);'],
	["semicolon missing", 'group_right("a", "b")\ngroup_right("c", "d");'],
	["quote in the name", 'group_right("a", "b\\"c");'],
	["umlaut in the name", 'group_right("a", "grüße");'],
	["empty group", 'group_right("", "b");'],
	["empty method", '\n\ngroup_right("a", "");'],
	["unterminated string", 'group_right("a, "b");\n'],
	["comment with /*", '/* nein */ group_right("a", "b");'],
	["three arguments", 'group_prefix("a", "b", "c");'],
];

const out = {
	comment: [
		"Configuration of a node (PLANUNG 3.2).",
		"node: input is the content of node.json (or json: the text of the file); expected is either config (complete, with defaults)",
		"or issues: [path, code], sorted by path. Codes: missing, type, range, format, unknown, duplicate, profile, conflict.",
		"appKeyFile: content of the file under appKeyFile as text or hex, or missing: true; expected is either key (the appKey) or issue [path, code].",
		"access: input is the text of access.datalog; expected is facts [kind, group, value] and code (canonical)",
		"or error_line (line of the first error, from 1).",
		"Generated with node examples/config-vectors.ts.",
	],
	node: nodeCases.map(([name, given]) => {
		// A string is the text of the file (for numbers like 1e3 that JSON.stringify rewrites).
		const json = typeof given === "string" ? given : undefined;
		const input = json === undefined ? given : JSON.parse(json);
		const r = checkNodeConfig(input);
		const head = json === undefined ? { name, input } : { name, json };
		return r.config ? { ...head, config: r.config } : { ...head, issues: r.issues.map((x) => [x.path, x.code]) };
	}),
	appKeyFile: keyFiles,
	access: accessCases.map(([name, input]) => {
		try {
			const facts = parseAccess(input);
			return { name, input, facts: facts.map((f) => [f.kind, f.group, f.value]), code: accessCode(facts) };
		} catch (e) {
			return { name, input, error_line: (e as { line: number }).line };
		}
	}),
};
writeFileSync(process.argv[2] ?? "../spec/vectors/config.json", JSON.stringify(out, null, 2) + "\n");
console.log(`config.json: ${nodeCases.length} configurations, ${keyFiles.length} app key files, ${accessCases.length} access texts`);
