import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addOwnRoot, addToken, authorize, callFacts, createAuthorizer, forgetRevoked, peerGroups, type TokenBundle, removePeer, revoke, revokeBy, setRootScope, sweepBusyChecks, tokenGrant } from "./authorizer.ts";
import { tokenGroups } from "./biscuit.ts";
import { attenuateToken, createRoot, inspectToken, issueToken } from "./roots.ts";
import { fromHex, toHex } from "./bytes.ts";
import { decodeValue, type Value } from "./cbor.ts";
import { parseAccess, type RootScope } from "./config.ts";
import type { Profile } from "./identity.ts";

type Step = { add?: { peer: string; token: string }; call?: { peer: string; method: string; kind: number; args: string; time: string }; groups?: { peer: string; time: string; roots?: string[] }; scope?: { root: string; scope: RootScope | null }; revoke?: string[]; expect?: unknown };
type Vectors = {
	node: string;
	peers: Record<string, string>;
	access: string;
	limits: { facts: number; iterations: number; timeMs: number; tokenSize: number; tokenBlocks: number };
	tokens: Record<string, { token: string; seal?: string; root_pq_key?: string }>;
	scenarios: Array<{ name: string; profile: Profile; roots: string[]; tokensPerPeer: number; limits?: { facts: number; iterations: number; timeMs: number }; access?: string; adminRemote?: boolean; scopes?: Array<{ root: string; scope: RootScope }>; steps: Step[] }>;
	facts: Array<{ name: string; peer: string; method: string; kind: number; args: string; time: string; facts: string | null }>;
	tokenGroups: Array<{ token: string; groups: string[] }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/authorizer.json", import.meta.url), "utf8")) as Vectors;

function bundle(name: string): TokenBundle {
	const t = v.tokens[name]!;
	return { token: fromHex(t.token), ...(t.seal ? { seal: fromHex(t.seal) } : {}), ...(t.root_pq_key ? { rootPqKey: fromHex(t.root_pq_key) } : {}) };
}

for (const sc of v.scenarios) {
	test(`Authorizer: ${sc.name}`, async () => {
		const az = await createAuthorizer({ profile: sc.profile, node: fromHex(v.node), roots: sc.roots.map(fromHex), access: parseAccess(sc.access ?? v.access), limits: { ...v.limits, ...sc.limits, tokensPerPeer: sc.tokensPerPeer }, adminRemote: sc.adminRemote ?? false });
		for (const x of sc.scopes ?? []) assert.ok(setRootScope(az, fromHex(x.root), x.scope));
		sc.steps.forEach((s, i) => {
			const where = `${sc.name}, step ${i + 1}`;
			if (s.add) assert.equal(addToken(az, fromHex(v.peers[s.add.peer]!), bundle(s.add.token)), s.expect, `${where}: add ${s.add.token}`);
			else if (s.revoke) revoke(az, s.revoke.map(fromHex));
			else if (s.scope) assert.ok(setRootScope(az, fromHex(s.scope.root), s.scope.scope));
			else if (s.call) {
				const c = s.call;
				sweepBusyChecks(az, Infinity); // the decision alone, however slow the computer is
				const d = authorize(az, { peer: fromHex(v.peers[c.peer]!), method: c.method, kind: c.kind, args: decodeValue(fromHex(c.args)) as Value[], now: new Date(c.time) });
				const want = s.expect as { allow: boolean; cached: boolean; busy?: boolean | null };
				// busy: missing = false, null: depends on the library
				assert.deepEqual(d, { ...want, busy: want.busy === null ? d.busy : (want.busy ?? false) }, `${where}: ${c.method} ${c.time}`);
			} else if (s.groups) {
				const g = s.groups;
				assert.deepEqual(peerGroups(az, fromHex(v.peers[g.peer]!), new Date(g.time), g.roots?.map(fromHex)), s.expect, `${where}: groups ${g.peer} ${g.time}`);
			}
		});
	});
}

test("group facts of the authority block (4e.6, GZ3)", () => {
	assert.ok(v.tokenGroups.length >= 10);
	for (const t of v.tokenGroups) assert.deepEqual(tokenGroups(fromHex(v.tokens[t.token]!.token)), t.groups, t.token);
});

test("facts of a call (8.3)", async () => {
	const az = await createAuthorizer({ profile: "classic", node: fromHex(v.node), roots: [] });
	for (const f of v.facts) {
		const got = callFacts(az, { peer: fromHex(f.peer), method: f.method, kind: f.kind, args: decodeValue(fromHex(f.args)) as Value[], now: new Date(f.time) });
		assert.equal(got ?? null, f.facts, f.name);
	}
});

test("own key as root (8.1, K8)", async () => {
	const seed = new Uint8Array(32).fill(7);
	const p1 = fromHex(v.peers.P1!);
	const classic = await createAuthorizer({ profile: "classic", node: fromHex(v.node), roots: [] });
	assert.equal(addToken(classic, p1, bundle("basis")), "root");
	assert.equal(toHex(addOwnRoot(classic, seed)), v.scenarios[0]!.roots[0]);
	assert.equal(addToken(classic, p1, bundle("basis")), "ok");
	// In profile pq the own ML-DSA key is known: no rootPqKey needed.
	const pq = await createAuthorizer({ profile: "pq", node: fromHex(v.node), roots: [] });
	assert.equal(toHex(addOwnRoot(pq, seed)), v.scenarios.find((s) => s.profile === "pq")!.roots[0]);
	assert.equal(addToken(pq, p1, bundle("pq_without_key")), "ok");
	assert.equal(authorize(pq, { peer: p1, method: "contacts.list", kind: 0, now: new Date("2027-01-01T00:00:00Z") }).allow, true);
});

test("revocation forgotten after until (8.8)", async () => {
	const sc = v.scenarios[0]!;
	const root0 = sc.roots[0] as string;
	const az = await createAuthorizer({ profile: sc.profile, node: fromHex(v.node), roots: [fromHex(root0)], access: parseAccess(v.access), limits: { ...v.limits, tokensPerPeer: 8 } });
	const p1 = fromHex(v.peers.P1!);
	const ids = (await inspectToken(bundle("basis").token, fromHex(root0))).blocks.map((b) => b.revocationId);
	const list = ids.map((revocationId) => ({ rootId: fromHex(root0), revocationId }));
	revokeBy(az, list);
	assert.notEqual(addToken(az, p1, bundle("basis")), "ok");
	forgetRevoked(az, list);
	assert.equal(az.revoked.size, 0);
	assert.equal(addToken(az, p1, bundle("basis")), "ok");
});

test("a right that outlives the connection: until its last token ends, or it is taken away (2.3)", async () => {
	const root = createRoot(new Uint8Array(32).fill(3), "classic");
	const p1 = fromHex(v.peers.P1!);
	const now = new Date("2027-01-01T00:00:00.400Z");
	const at = (s: number) => new Date(Date.parse("2027-01-01T00:00:00Z") + s * 1000);
	const make = async (prefix: string, s: number) => (await issueToken(root, { holder: p1, rights: ["echo"], prefixes: [prefix], expires: at(s) })) as TokenBundle;
	const fresh = async (...tokens: TokenBundle[]) => {
		const az = await createAuthorizer({ profile: "classic", node: fromHex(v.node), roots: [root.rootId], limits: { ...v.limits, timeMs: 1000, tokensPerPeer: 8 } });
		for (const t of tokens) assert.equal(addToken(az, p1, t), "ok");
		return az;
	};
	const [short, long, other] = [await make("node.", 100), await make("node.dht.", 5000), await make("admin.", 9000)];
	const grant = (az: Awaited<ReturnType<typeof fresh>>, maxS = 90_000) => tokenGrant(az, p1, "node.dht.join", now, maxS);
	assert.equal(grant(await fresh()), undefined);
	assert.equal(grant(await fresh(other)), undefined);
	assert.equal(grant(await fresh(short))!.until, at(100).getTime());
	const az = await fresh(short, long, other);
	const g = grant(az)!;
	assert.equal(g.until, at(5000).getTime());
	assert.equal(grant(az, 60)!.until, at(60).getTime(), "not further than asked for");
	// an added block may end it earlier
	const cut = { token: await attenuateToken(long.token, root.rootId, { expires: at(700) }) };
	assert.equal(grant(await fresh(cut))!.until, at(700).getTime());
	// it does not need the connection, but follows the rules
	const before = az.version;
	removePeer(az, p1);
	assert.deepEqual([grant(az), az.version, g.holds(at(4999)), g.holds(at(5000))], [undefined, before, true, false]);
	assert.ok(setRootScope(az, root.rootId, { prefixes: ["admin."], groups: [] }));
	assert.deepEqual([az.version > before, g.holds(now)], [true, false]);
	setRootScope(az, root.rootId, null);
	assert.equal(g.holds(now), true);
	revoke(az, [(await inspectToken(long.token, root.rootId)).blocks[0]!.revocationId]);
	assert.deepEqual([g.holds(at(99)), g.holds(at(100))], [true, false], "the other token still gives it");
});
