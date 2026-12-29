/**
 * Generates vectors/partner.json (SPEC 8.13, PLANUNG DK20 to DK25): what a node does with mandates:
 * the form of a token that brings some along, and sequences of presenting, calling, revoking and
 * changing the trust in roots. Every expectation is written down here; the generator fails if the
 * TypeScript library decides otherwise.
 *
 *   node examples/partner-vectors.ts ../spec/vectors/partner.json
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { addRoot, addToken, authorize, createAuthorizer, peerGroups, removeRoot, revokeBy, setRootPqKey, setRootScope, tokenAdmits, type TokenBundle } from "../src/authorizer.ts";
import { partnerRoots } from "../src/authorizer-partner.ts";
import { toHex } from "../src/bytes.ts";
import { encodeValue, type Value } from "../src/cbor.ts";
import { parseAccess, type RootScope } from "../src/config.ts";
import { createIdentity, type Profile } from "../src/identity.ts";
import { type MandateScope, readMandate, signMandate } from "../src/mandate.ts";
import { createRoot, inspectToken, issueToken, type Root } from "../src/roots.ts";
import { type BundleMandate, bundleFromValue, bundleValue } from "../src/token.ts";

const out = process.argv[2] ?? "../spec/vectors/partner.json";
const seed = (b: number) => new Uint8Array(32).fill(b);
const NODE = createIdentity(seed(1), "classic").peerId;
const peers = { alice: createIdentity(seed(2), "classic").peerId, bob: createIdentity(seed(3), "classic").peerId };
const DAY = 86_400;
const T0 = 1798761600; // 2027-01-01
const ACCESS = 'group_right("org:partner", "chat.send");\ngroup_prefix("org:partner", "wiki.");\ngroup_right("admins", "chat.send");\ngroup_right("zone:ch", "chat.send");\ngroup_prefix("org:partner", "admin.");\n';
const limits = { timeMs: 1000, facts: 1000, iterations: 100, tokenSize: 4096, tokenBlocks: 8, tokensPerPeer: 8 };

type Peer = keyof typeof peers;
type Step =
	| { present: { peer: Peer; token: string }; at: number; expect: string }
	| { call: { peer: Peer; method: string }; at: number; expect: boolean }
	| { groups: Peer; at: number; roots?: string[]; expect: string[] }
	| { admits: Peer; at: number; expect: boolean }
	| { revoke: { root: string; ids: string[] } }
	| { scope: { root: string; scope: RootScope | null } }
	| { addRoot: string }
	| { removeRoot: string }
	| { partners: string[]; at: number };
type Plan = { name: string; profile: Profile; roots: string[]; keys?: Record<string, string>; steps: Step[] };

const tokens: Record<string, TokenBundle> = {};
const rootIds: Record<string, string> = {};
const ids: Record<string, string> = {};

const scope: MandateScope = { prefixes: ["shop."], groups: ["org:partner"], maxDays: 30 };
async function make(profile: Profile) {
	const x = profile === "pq" ? "pq " : "";
	const root = (b: number): Root => createRoot(seed(b), profile);
	const r = { own: root(11), partner: root(12), other: root(13), limited: root(14) };
	for (const [k, v] of Object.entries(r)) rootIds[x + k] = toHex(v.rootId);
	const nonce = (b: number) => new Uint8Array(16).fill(b);
	const mandate = (issuer: Root, partner: Root, n: number, o: { scope?: MandateScope; from?: number; until?: number } = {}): BundleMandate => {
		const m = signMandate(issuer, { partner: partner.rootId, scope: o.scope ?? scope, from: o.from ?? T0, until: o.until ?? T0 + 90 * DAY, nonce: nonce(n) }, { deterministic: true });
		return { mandate: m, ...(issuer.mldsa ? { issuerPqKey: issuer.mldsa.publicKey } : {}) };
	};
	const token = async (name: string, by: Root, holder: Peer, expires: number | undefined, mandates: BundleMandate[] | undefined, grant: { rights?: string[]; prefixes?: string[]; groups?: string[] }) => {
		const t = await issueToken(by, { holder: peers[holder], ...grant, ...(expires === undefined ? {} : { expires: new Date(expires * 1000) }) }, { deterministic: true });
		tokens[x + name] = { ...t, ...(mandates ? { mandates } : {}) };
		ids[x + name] = toHex((await inspectToken(t.token, by.rootId)).blocks[0]!.revocationId);
	};
	const idOf = (name: string, m: BundleMandate) => (ids[x + name] = toHex(readMandate(m.mandate)!.id));
	return { r, mandate, token, idOf };
}

const all = { prefixes: [""], groups: ["org:partner", "admins", "zone:ch"] }; // what a partner that wants too much writes
const c = await make("classic");
const m1 = c.mandate(c.r.own, c.r.partner, 1);
c.idOf("mandate 1", m1);
const zone = c.mandate(c.r.own, c.r.partner, 2, { scope: { prefixes: ["stock."], groups: ["zone:ch"], maxDays: 7 }, until: T0 + 200 * DAY });
c.idOf("mandate zone", zone);
await c.token("all", c.r.partner, "alice", T0 + 20 * DAY, [m1], all);
await c.token("without mandate", c.r.partner, "alice", T0 + 20 * DAY, undefined, all);
await c.token("bob", c.r.partner, "bob", T0 + 20 * DAY, undefined, all);
await c.token("60 days", c.r.partner, "alice", T0 + 60 * DAY, [m1], all);
await c.token("no expiry", c.r.partner, "alice", undefined, [m1], all);
await c.token("until after the mandate", c.r.partner, "alice", T0 + 100 * DAY, [m1], all);
await c.token("until after the mandate, with a new one", c.r.partner, "alice", T0 + 100 * DAY, [c.mandate(c.r.own, c.r.partner, 7, { from: T0 + 85 * DAY, until: T0 + 170 * DAY })], all);
await c.token("both", c.r.partner, "alice", T0 + 16 * DAY, [m1, zone], all);
await c.token("renewed", c.r.partner, "alice", T0 + 110 * DAY, [zone], all);
await c.token("early mandate", c.r.partner, "alice", T0 + 20 * DAY, [c.mandate(c.r.own, c.r.partner, 3, { from: T0 + DAY })], all);
await c.token("mandate of a stranger", c.r.partner, "alice", T0 + 20 * DAY, [c.mandate(c.r.other, c.r.partner, 4)], all);
await c.token("mandate for another partner", c.r.partner, "alice", T0 + 20 * DAY, [c.mandate(c.r.own, c.r.other, 5)], all);
await c.token("passed on by the partner", c.r.other, "alice", T0 + 20 * DAY, [m1, c.mandate(c.r.partner, c.r.other, 6)], all);
{
	const forged = m1.mandate.slice();
	forged[forged.length - 1]! ^= 1;
	await c.token("mandate with a broken signature", c.r.partner, "alice", T0 + 20 * DAY, [{ mandate: forged }], all);
	await c.token("a broken and a good mandate", c.r.partner, "alice", T0 + 20 * DAY, [{ mandate: forged }, { mandate: Uint8Array.of(1) }, m1], all);
}
for (let i = 0; i < 5; i++) await c.token(`mandate ${i + 1} of 5`, c.r.partner, "alice", T0 + 20 * DAY, [c.mandate(c.r.own, c.r.partner, 20 + i, { scope: { prefixes: [`p${i + 1}.`], groups: [], maxDays: 30 } })], all);
await c.token("own", c.r.own, "alice", T0 + 20 * DAY, undefined, { rights: ["base.read"] });
await c.token("limited", c.r.limited, "bob", T0 + 20 * DAY, undefined, { prefixes: ["news."] });

const p = await make("pq");
const q1 = p.mandate(p.r.own, p.r.partner, 1);
p.idOf("mandate 1", q1);
await p.token("all", p.r.partner, "alice", T0 + 20 * DAY, [q1], all);
await p.token("without the key of the issuer", p.r.partner, "alice", T0 + 20 * DAY, [{ mandate: q1.mandate }], all);
await p.token("without mandate", p.r.partner, "bob", T0 + 20 * DAY, undefined, all);
await p.token("with a foreign key", p.r.partner, "alice", T0 + 20 * DAY, [{ mandate: q1.mandate, issuerPqKey: p.r.partner.mldsa!.publicKey }], all);

const T1 = T0 + 10 * DAY;
const present = (peer: Peer, token: string, expect = "ok", at = T1): Step => ({ present: { peer, token }, at, expect });
const call = (peer: Peer, method: string, expect: boolean, at = T1): Step => ({ call: { peer, method }, at, expect });
const allowed = ["shop.buy", "chat.send", "wiki.read"];
const denied = ["base.read", "stock.list", "admin.status", "admin.roots.add", "admin.config.set", "node.load.get", "$lookup"];

const plans: Plan[] = [
	{
		name: "a partner gets the scope of the mandate and nothing more",
		profile: "classic",
		roots: ["own"],
		steps: [
			{ partners: [], at: T1 },
			present("alice", "all"),
			{ partners: ["partner"], at: T1 },
			...allowed.map((m) => call("alice", m, true)),
			...denied.map((m) => call("alice", m, false)),
			{ groups: "alice", at: T1, expect: ["org:partner"] },
			{ groups: "alice", at: T1, roots: ["own"], expect: [] },
			{ admits: "alice", at: T1, expect: true },
			call("bob", "shop.buy", false),
			present("alice", "all", "duplicate"),
			present("bob", "all", "holder"),
		],
	},
	{
		name: "without a mandate that counts there is no token",
		profile: "classic",
		roots: ["own"],
		steps: [
			present("alice", "without mandate", "root"),
			present("alice", "mandate of a stranger", "mandate"),
			present("alice", "mandate for another partner", "mandate"),
			present("alice", "passed on by the partner", "mandate"),
			present("alice", "mandate with a broken signature", "mandate"),
			present("alice", "early mandate", "mandate", T0),
			present("alice", "all", "mandate", T0 - 301),
			present("alice", "all", "mandate", T0 + 90 * DAY),
			{ partners: [], at: T1 },
			{ admits: "alice", at: T1, expect: false },
			present("alice", "a broken and a good mandate"),
			call("alice", "shop.buy", true),
			// known by now, so it need not come along again; still nothing for what a partner passes on
			present("bob", "bob"),
			call("bob", "shop.buy", true),
			present("alice", "passed on by the partner", "mandate"),
		],
	},
	{
		name: "the mandate ends, and a new one takes its place",
		profile: "classic",
		roots: ["own"],
		steps: [
			present("alice", "until after the mandate", "ok", T0 + 80 * DAY),
			call("alice", "shop.buy", true, T0 + 80 * DAY),
			{ admits: "alice", at: T0 + 90 * DAY - 1, expect: true },
			call("alice", "shop.sell", true, T0 + 90 * DAY - 1),
			// the answer that was kept ends with the mandate as well
			call("alice", "shop.sell", false, T0 + 90 * DAY),
			{ groups: "alice", at: T0 + 90 * DAY, expect: [] },
			{ admits: "alice", at: T0 + 90 * DAY, expect: false },
			{ partners: [], at: T0 + 90 * DAY },
			present("alice", "until after the mandate", "mandate", T0 + 95 * DAY),
			// the same token once more, with a new mandate
			present("alice", "until after the mandate, with a new one", "ok", T0 + 95 * DAY),
			call("alice", "shop.sell", true, T0 + 95 * DAY),
			present("alice", "until after the mandate, with a new one", "duplicate", T0 + 95 * DAY),
		],
	},
	{
		name: "a token may not hold for longer than maxDays",
		profile: "classic",
		roots: ["own"],
		steps: [
			present("alice", "60 days"),
			call("alice", "shop.one", false),
			{ admits: "alice", at: T1, expect: false },
			call("alice", "shop.two", true, T0 + 31 * DAY),
		],
	},
	{
		name: "a token without expiry never counts",
		profile: "classic",
		roots: ["own"],
		steps: [present("alice", "no expiry"), call("alice", "shop.buy", false), { groups: "alice", at: T1, expect: [] }, { admits: "alice", at: T1, expect: false }],
	},
	{
		name: "two mandates are not mixed",
		profile: "classic",
		roots: ["own"],
		steps: [
			present("alice", "both", "ok", T0 + 8 * DAY),
			call("alice", "shop.buy", true, T0 + 8 * DAY),
			call("alice", "stock.list", false, T0 + 8 * DAY), // this mandate allows only tokens of 7 days
			{ groups: "alice", at: T0 + 8 * DAY, expect: ["org:partner"] },
			call("alice", "stock.list", true),
			{ groups: "alice", at: T1, expect: ["org:partner", "zone:ch"] },
			call("alice", "base.read", false),
			present("alice", "renewed", "ok", T0 + 104 * DAY),
			call("alice", "stock.list", true, T0 + 104 * DAY),
			call("alice", "shop.buy", false, T0 + 104 * DAY),
			{ groups: "alice", at: T0 + 104 * DAY, expect: ["zone:ch"] },
		],
	},
	{
		name: "at most four mandates of a partner",
		profile: "classic",
		roots: ["own"],
		steps: [
			...[1, 2, 3, 4].map((i) => present("alice", `mandate ${i} of 5`)),
			present("alice", "mandate 5 of 5"),
			call("alice", "p4.x", true),
			call("alice", "p5.x", false),
		],
	},
	{
		name: "revoked: the mandate, a token by its partner, a token by the own root",
		profile: "classic",
		roots: ["own"],
		steps: [
			present("alice", "all"),
			present("bob", "bob"),
			{ revoke: { root: "partner", ids: ["bob"] } },
			call("bob", "shop.buy", false),
			call("alice", "shop.buy", true),
			present("bob", "bob", "revoked"),
			{ revoke: { root: "own", ids: ["mandate 1"] } },
			call("alice", "shop.buy", false),
			{ groups: "alice", at: T1, expect: [] },
			{ admits: "alice", at: T1, expect: false },
			{ partners: [], at: T1 },
			present("alice", "a broken and a good mandate", "mandate"),
			present("alice", "both"), // the zone mandate still holds
			{ revoke: { root: "own", ids: ["both"] } },
			present("alice", "both", "revoked"),
		],
	},
	{
		name: "whose revocation counts: a partner and a root with a scope reach only what they have signed",
		profile: "classic",
		roots: ["own", "limited"],
		steps: [
			{ scope: { root: "limited", scope: { prefixes: ["news."], groups: [] } } },
			present("alice", "all"),
			present("alice", "own"),
			present("bob", "limited"),
			{ revoke: { root: "partner", ids: ["own", "limited", "mandate 1"] } },
			{ revoke: { root: "limited", ids: ["own", "all", "mandate 1"] } },
			{ revoke: { root: "other", ids: ["own", "all", "limited", "mandate 1"] } },
			call("alice", "base.read", true),
			call("alice", "shop.buy", true),
			call("bob", "news.read", true),
			// without its scope the same revocations count for everything
			{ scope: { root: "limited", scope: null } },
			call("alice", "base.read", false),
			call("alice", "shop.buy", false),
			call("bob", "news.read", true),
			{ revoke: { root: "own", ids: ["limited"] } },
			call("bob", "news.read", false),
		],
	},
	{
		name: "the trust in the issuer is asked anew each time",
		profile: "classic",
		roots: ["own", "other"],
		steps: [
			present("alice", "all"),
			call("alice", "shop.buy", true),
			{ scope: { root: "own", scope: { prefixes: ["shop."], groups: ["org:partner"] } } },
			call("alice", "shop.buy", false),
			{ admits: "alice", at: T1, expect: false },
			present("bob", "bob", "root"),
			{ scope: { root: "own", scope: null } },
			call("alice", "shop.buy", true),
			{ removeRoot: "own" },
			call("alice", "shop.buy", false),
			{ partners: [], at: T1 },
			{ addRoot: "own" },
			call("alice", "shop.buy", true),
		],
	},
	{
		name: "a partner becomes a root without a scope: what it has revoked counts for everything",
		profile: "classic",
		roots: ["own"],
		steps: [
			present("alice", "own"),
			{ revoke: { root: "partner", ids: ["own"] } },
			call("alice", "base.read", true),
			{ addRoot: "partner" },
			call("alice", "base.read", false),
			present("alice", "own", "revoked"),
		],
	},
	{
		name: "a partner that is a root itself has only that entry",
		profile: "classic",
		roots: ["own", "partner"],
		steps: [
			{ scope: { root: "partner", scope: { prefixes: ["wiki."], groups: [] } } },
			present("alice", "all"),
			{ partners: [], at: T1 },
			call("alice", "wiki.read", true),
			call("alice", "shop.buy", false),
			call("alice", "chat.send", false),
			{ groups: "alice", at: T1, expect: [] },
		],
	},
	{
		name: "profile pq",
		profile: "pq",
		roots: ["own"],
		steps: [
			present("alice", "without the key of the issuer", "mandate"),
			present("alice", "with a foreign key", "mandate"),
			present("alice", "all"),
			{ partners: ["partner"], at: T1 },
			...allowed.map((m) => call("alice", m, true)),
			...denied.map((m) => call("alice", m, false)),
			present("bob", "without mandate"),
			{ revoke: { root: "own", ids: ["mandate 1"] } },
			call("alice", "shop.buy", false),
			call("bob", "shop.buy", false),
		],
	},
	{
		name: "profile pq: the key of the issuer is known",
		profile: "pq",
		roots: ["own"],
		keys: { own: toHex(p.r.own.mldsa!.publicKey) },
		steps: [present("alice", "without the key of the issuer"), call("alice", "shop.buy", true)],
	},
];

const scenarios = [];
for (const plan of plans) {
	const x = plan.profile === "pq" ? "pq " : "";
	const root = (n: string) => Uint8Array.from(Buffer.from(rootIds[x + n]!, "hex"));
	const az = await createAuthorizer({ profile: plan.profile, node: NODE, roots: plan.roots.map(root), access: parseAccess(ACCESS), limits });
	for (const [n, k] of Object.entries(plan.keys ?? {})) assert.ok(setRootPqKey(az, root(n), Uint8Array.from(Buffer.from(k, "hex"))));
	const steps = plan.steps.map((s, i) => {
		const where = `${plan.name}, step ${i + 1}: ${JSON.stringify(s)}`;
		if ("present" in s) assert.equal(addToken(az, peers[s.present.peer], tokens[x + s.present.token]!, s.at * 1000), s.expect, where);
		else if ("call" in s) assert.equal(authorize(az, { peer: peers[s.call.peer], method: s.call.method, kind: 0, now: new Date(s.at * 1000) }).allow, s.expect, where);
		else if ("groups" in s) assert.deepEqual(peerGroups(az, peers[s.groups], new Date(s.at * 1000), s.roots?.map(root)).groups, s.expect, where);
		else if ("admits" in s) assert.equal(tokenAdmits(az, peers[s.admits], s.at * 1000), s.expect, where);
		else if ("partners" in s) assert.deepEqual(partnerRoots(az, s.at * 1000).map((r) => toHex(r.rootId)), s.partners.map((n) => toHex(root(n))), where);
		else if ("revoke" in s) revokeBy(az, s.revoke.ids.map((n) => ({ rootId: root(s.revoke.root), revocationId: Uint8Array.from(Buffer.from(ids[x + n]!, "hex")) })));
		else if ("scope" in s) assert.ok(setRootScope(az, root(s.scope.root), s.scope.scope), where);
		else if ("addRoot" in s) assert.ok(addRoot(az, root(s.addRoot)), where);
		else removeRoot(az, root(s.removeRoot));
		return s;
	});
	scenarios.push({ ...plan, steps });
}

// The form of the answer to `$token`, `alt1…` and the files: with the mandates at the end
const [a, b, d] = [Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4, 5, 6)];
const forms: { name: string; value: Value; ok: boolean }[] = [
	{ name: "token", value: [a], ok: true },
	{ name: "token, seal, key", value: [a, b, d], ok: true },
	{ name: "token, mandate", value: [a, [[b]]], ok: true },
	{ name: "token, seal, mandate with key", value: [a, b, [[d, a]]], ok: true },
	{ name: "token, seal, key, 4 mandates", value: [a, b, d, [[a], [b], [d], [a, b]]], ok: true },
	{ name: "5 mandates", value: [a, [[a], [b], [d], [a, b], [b]]], ok: false },
	{ name: "empty list of mandates", value: [a, []], ok: false },
	{ name: "empty mandate", value: [a, [[]]], ok: false },
	{ name: "mandate with 3 parts", value: [a, [[a, b, d]]], ok: false },
	{ name: "mandate as bytes", value: [a, [b]], ok: false },
	{ name: "mandates before the seal", value: [a, [[b]], d], ok: false },
	{ name: "two lists", value: [a, [[b]], [[b]]], ok: false },
	{ name: "4 parts without a list", value: [a, b, d, a], ok: false },
	{ name: "only mandates", value: [[[b]]], ok: false },
	{ name: "text", value: [a, "x"], ok: false },
	{ name: "nothing", value: [], ok: false },
];
for (const f of forms) {
	const r = bundleFromValue(f.value);
	assert.equal(r !== undefined, f.ok, f.name);
	if (r) assert.deepEqual(bundleValue(r), f.value, f.name);
}

const doc = {
	comment: "SPEC 8.13: mandates in a node. Generated with js/examples/partner-vectors.ts. tokens: CBOR of the answer to $token; ids: revocation IDs of the tokens and IDs of the mandates; at: Unix seconds. In scenarios of profile pq the names of tokens, roots and ids have the prefix \"pq \".",
	node: toHex(NODE),
	peers: Object.fromEntries(Object.entries(peers).map(([k, v]) => [k, toHex(v)])),
	access: ACCESS,
	limits,
	roots: rootIds,
	ids,
	tokens: Object.fromEntries(Object.entries(tokens).map(([k, t]) => [k, toHex(encodeValue(bundleValue(t)))])),
	forms: forms.map((f) => ({ name: f.name, value: toHex(encodeValue(f.value)), ok: f.ok })),
	scenarios,
};
writeFileSync(out, `${JSON.stringify(doc, null, "\t")}\n`);
console.log(`${out}: ${scenarios.length} scenarios, ${scenarios.reduce((n, s) => n + s.steps.length, 0)} steps, ${Object.keys(tokens).length} tokens, ${forms.length} forms`);
