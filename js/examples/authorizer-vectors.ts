/**
 * Generates vectors/authorizer.json (PLANUNG 3.3): sequences of addToken, authorize and revoke
 * with expected results, plus the facts of a call (SPEC 8.3) as text.
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json
 *
 * Biscuit signatures are random; the file is therefore only regenerated when needed.
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --extend
 *
 * extends an existing file with the cases from `EXTRA` (built from its bytes, with
 * expectations from this authorizer) and leaves everything else as it is.
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --groups
 *
 * adds (or replaces) the tokens `g_*`, the scenarios on groups (4e.6, PLANUNG GZ3–GZ6) and
 * `tokenGroups`, and leaves everything else as it is.
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --scopes
 *
 * adds (or replaces) the tokens `s_*` and the scenarios on scopes of roots (PLANUNG BR4–BR9).
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --unsigned
 *
 * adds (or replaces) the tokens `u_*` and the scenarios with an unsigned block in front of the
 * signed one (SPEC 8.2).
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --extend-scope
 *
 * adds the scenarios for roots with a scope (PLANUNG 68, EL3) the same way.
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --extend-days
 *
 * adds the tokens `d_*` and the scenario for `maxDays` of a scope (PLANUNG MD1) the same way.
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --busy
 *
 * adds (or replaces) the token `slow` and the scenario on checks that take too long (PLANUNG HL1,
 * HL10), and marks `busy` in the one on the time limit.
 *
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --own-facts
 *
 * adds (or replaces) the tokens `f_*` and the scenarios on facts that a restricted root writes into
 * its own token (PLANUNG TK1), on empty bytes and negative numbers as an argument (TK2) and on one token with other bytes (TK6).
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
	addToken,
	attenuateToken,
	authorize,
	callFacts,
	createAuthorizer,
	createIdentity,
	createRoot,
	decodeValue,
	encodeValue,
	fromHex,
	inspectToken,
	issueToken,
	loadBiscuit,
	parseAccess,
	peerGroups,
	type Profile,
	revoke,
	type RootScope,
	setRootScope,
	type TokenBundle,
	tokenGroups,
	toHex,
	type Value,
} from "../src/main.ts";

const b = await loadBiscuit();
const peer = (n: number) => createIdentity(new Uint8Array(32).fill(n), "classic").peerId;
const P1 = peer(1);
const P2 = peer(2);
const P3 = peer(3);
const NODE = peer(5);
const rootA = createRoot(new Uint8Array(32).fill(7), "classic");
const rootB = createRoot(new Uint8Array(32).fill(8), "classic");
const rootQ = createRoot(new Uint8Array(32).fill(7), "pq");
const EXP = new Date("2027-03-01T00:00:00Z");
const ACCESS = 'group_right("admins", "status");\ngroup_prefix("admins", "admin.");';

function custom(root: typeof rootA, code: string, blocks: string[] = []): Uint8Array {
	const builder = b.Biscuit.builder();
	builder.addCode(code);
	let t = builder.build(b.PrivateKey.fromBytes(root.seed, b.SignatureAlgorithm.Ed25519));
	for (const c of blocks) {
		const bb = b.Biscuit.block_builder();
		bb.addCode(c);
		t = t.appendBlock(bb);
	}
	return t.toBytes();
}

const precheck = JSON.parse(readFileSync(new URL("../../spec/vectors/token-precheck.json", import.meta.url), "utf8")) as { precheck: Array<{ name: string; token: string }> };
const pv = (name: string) => fromHex(precheck.precheck.find((x) => x.name === name)!.token);

const basis = (await issueToken(rootA, { holder: P1, rights: ["echo"], prefixes: ["contacts."], groups: ["admins"], expires: EXP })).token;
const tokens: Record<string, TokenBundle> = {
	basis: { token: basis },
	second: { token: (await issueToken(rootA, { holder: P1, rights: ["lb.addrs"], expires: EXP })).token },
	p2: { token: (await issueToken(rootA, { holder: P2, rights: ["echo"], expires: EXP })).token },
	foreign_root: { token: (await issueToken(rootB, { holder: P1, rights: ["echo"], expires: EXP })).token },
	expired: { token: (await issueToken(rootA, { holder: P1, rights: ["echo"], expires: new Date("2026-06-01T00:00:00Z") })).token },
	att86: {
		token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo"); right_prefix("contacts."); check if time($t), $t < 2027-03-01T00:00:00Z;`, [
			`check if method($m), {"echo", "lb.addrs"}.contains($m) or method("contacts.put"), arg(0, $k), {hex:aa01, hex:bb02}.contains($k);
check if time($t), $t < 2027-01-15T00:00:00Z;`,
		]),
	},
	// […] is an array in biscuit-auth (Datalog 3.3), even if the block carries version 3.
	array: { token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo");`, [`check if method($m), ["echo"].contains($m);`]) },
	join: { token: custom(rootA, `holder(hex:${toHex(P2)}); right("echo");\n${Array.from({ length: 40 }, (_, i) => `a(${i});`).join("\n")}\np(0) <- a($x), a($y);`) },
	many_facts: { token: custom(rootA, `holder(hex:${toHex(P3)}); right("echo");\n${Array.from({ length: 300 }, (_, i) => `a(${i});`).join("\n")}`) },
	bomb: { token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo");\n${Array.from({ length: 40 }, (_, i) => `a(${i});`).join("\n")}\np($x, $y, $z) <- a($x), a($y), a($z);`) },
	nine: { token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo");`, Array.from({ length: 8 }, (_, i) => `check if time($t), $t < 2027-0${(i % 9) + 1}-01T00:00:00Z;`)) },
	large: { token: pv("4097 bytes") },
	version6: { token: pv("attenuation with version 6 (as with !=)") },
	garbage: { token: fromHex("deadbeef") },
};
const pq1 = await issueToken(rootQ, { holder: P1, rights: ["echo"], expires: EXP }, { deterministic: true });
const pq2 = await issueToken(rootQ, { holder: P1, rights: ["contacts.list"], expires: EXP }, { deterministic: true });
const pq3 = await issueToken(rootQ, { holder: P1, rights: ["status"], expires: EXP }, { deterministic: true });
Object.assign(tokens, {
	pq_basis: pq1,
	pq_without_key: { token: pq2.token, seal: pq2.seal },
	pq_without_seal: { token: pq3.token },
	pq_wrong_seal: { token: pq3.token, seal: pq1.seal, rootPqKey: pq1.rootPqKey },
});

type Step =
	| { add: { peer: string; token: string }; expect: string }
	| { call: { peer: string; method: string; kind: number; args: string; time: string }; expect: { allow: boolean; cached: boolean; busy?: boolean | null } }
	| { revoke: string[] };
type Scenario = { name: string; profile: Profile; roots: string[]; tokensPerPeer: number; limits?: { facts: number; iterations: number; timeMs: number }; access?: string; steps: Step[] };

const T1 = "2027-01-01T00:00:00Z";
const later = (s: number) => new Date(Date.parse(T1) + s * 1000).toISOString().replace(/\.000Z$/, "Z");
const hexPeer: Record<string, Uint8Array> = { P1, P2, P3 };
const add = (p: string, t: string): [string, string] => [p, t];
/** The expectation as the file has it: `busy` only when it is true. */
const shownDecision = ({ busy, ...d }: { allow: boolean; cached: boolean; busy: boolean }) => (busy ? { ...d, busy } : d);
const call = (p: string, method: string, time = T1, args: Value[] = [], kind = 0) => ({ p, method, time, args, kind });
const rev0 = async (name: string) => toHex((await inspectToken(tokens[name]!.token, rootA.rootId)).blocks[0]!.revocationId);

if (process.argv.includes("--scopes")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as { tokens: Record<string, { token: string }>; scenarios: Array<{ name: string } & Record<string, unknown>>; comment: string[] } & Record<string, unknown>;
	const h = (p: Uint8Array) => `hex:${toHex(p)}`;
	const s: Record<string, Uint8Array> = {
		// Everything a root can write: all methods, groups, and a takeover method by name.
		s_all: (await issueToken(rootB, { holder: P1, rights: ["admin.roots.add"], prefixes: [""], groups: ["admins", "org:x"], expires: EXP })).token,
		s_group: (await issueToken(rootB, { holder: P2, groups: ["org:x", "admins"], expires: EXP })).token,
		// Own facts that look like a scope have no effect (BR5).
		// also allowed_group from the earlier form of scopes (PLANUNG ZB1): a token cannot bring it.
		s_fake: custom(rootB, `holder(${h(P3)}); group("admins"); scope_group("admins"); allowed_group("admins"); allowed_group($g) <- group($g); scope_prefix(""); prefixes("");`),
	};
	const access = `${ACCESS}\ngroup_right("org:x", "compute.start");\ngroup_right("org:x", "echo");`;
	const narrow: RootScope = { prefixes: ["compute.", "admin."], groups: ["org:x"] };
	type SStep = [string, string] | ReturnType<typeof call> | { scope: RootScope | null } | { peer: string; time: string };
	const splans: Array<{ name: string; steps: SStep[] }> = [
		{
			name: "Scope of a root (BR4–BR9)",
			steps: [
				add("P1", "s_all"), call("P1", "compute.start"), call("P1", "echo"), call("P1", "status"), call("P1", "admin.status"), call("P1", "admin.roots.add"), call("P1", "admin.config.set"),
				add("P2", "s_group"), call("P2", "compute.start"), call("P2", "admin.status"), call("P2", "echo"), { peer: "P2", time: T1 },
				add("P3", "s_fake"), call("P3", "admin.status"), call("P3", "status"),
				add("P1", "basis"), call("P1", "echo", later(61)), call("P1", "status", later(61)),
				{ scope: null }, call("P2", "admin.status"), call("P1", "admin.roots.add"), { peer: "P2", time: T1 },
				{ scope: { prefixes: [], groups: [] } }, call("P2", "compute.start"), call("P3", "admin.status"), { peer: "P2", time: T1 },
				{ scope: { prefixes: [""], groups: ["admins"] } }, call("P2", "admin.status"), call("P2", "compute.start"), call("P1", "admin.roots.add"), { peer: "P2", time: T1 },
			],
		},
	];
	const scen: Array<Record<string, unknown>> = [];
	for (const plan of splans) {
		const az = await createAuthorizer({ profile: "classic", node: NODE, roots: [rootA.rootId, rootB.rootId], access: parseAccess(access), adminRemote: true, limits: { timeMs: 1000, tokensPerPeer: 8 } });
		setRootScope(az, rootB.rootId, narrow);
		const steps: unknown[] = [];
		for (const st of plan.steps) {
			if (Array.isArray(st)) steps.push({ add: { peer: st[0], token: st[1] }, expect: addToken(az, hexPeer[st[0]]!, s[st[1]] ? { token: s[st[1]]! } : tokens[st[1]]!) });
			else if ("scope" in st) {
				setRootScope(az, rootB.rootId, st.scope);
				steps.push({ scope: { root: toHex(rootB.rootId), scope: st.scope } });
			} else if ("method" in st) {
				const d = authorize(az, { peer: hexPeer[st.p]!, method: st.method, kind: st.kind, args: st.args, now: new Date(st.time) });
				steps.push({ call: { peer: st.p, method: st.method, kind: st.kind, args: toHex(encodeValue(st.args)), time: st.time }, expect: shownDecision(d) });
			} else steps.push({ groups: { peer: st.peer, time: st.time }, expect: peerGroups(az, hexPeer[st.peer]!, new Date(st.time)) });
		}
		scen.push({ name: plan.name, profile: "classic", roots: [toHex(rootA.rootId), toHex(rootB.rootId)], scopes: [{ root: toHex(rootB.rootId), scope: narrow }], adminRemote: true, tokensPerPeer: 8, access, steps });
	}
	const names = new Set(scen.map((x) => x.name));
	old.scenarios = [...old.scenarios.filter((x) => !names.has(x.name)), ...(scen as typeof old.scenarios)];
	for (const k of Object.keys(old.tokens)) if (k.startsWith("s_")) delete old.tokens[k];
	for (const [k, t] of Object.entries(s)) old.tokens[k] = { token: toHex(t) };
	const note = "scopes (PLANUNG BR1–BR9): scope of a restricted root at the start; step scope sets it anew (null = unrestricted) and clears the caches. adminRemote: takeover methods over the network (11.1).";
	if (!old.comment.includes(note)) old.comment.splice(old.comment.length - 1, 0, note);
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	console.log(`authorizer.json: ${scen.length} scope scenarios, ${Object.keys(s).length} tokens`);
	process.exit(0);
}

if (process.argv.includes("--unsigned")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as { tokens: Record<string, { token: string }>; scenarios: Array<{ name: string } & Record<string, unknown>> } & Record<string, unknown>;
	// Content of the length-delimited protobuf field that starts at `at`.
	const content = (t: Uint8Array, at: number): { from: number; to: number } => {
		let [n, i] = [0, at + 1];
		for (let shift = 0; ; shift += 7) {
			n |= (t[i]! & 0x7f) << shift;
			if (t[i++]! < 0x80) return { from: i, to: i + n };
		}
	};
	const field = (no: number, c: Uint8Array): Uint8Array => {
		const len: number[] = [];
		for (let n = c.length; ; n >>>= 7) {
			len.push(n > 0x7f ? (n & 0x7f) | 0x80 : n);
			if (n <= 0x7f) return Uint8Array.from([(no << 3) | 2, ...len, ...c]);
		}
	};
	// Puts the authority block of `other` in front of the signed one; the signature stays valid,
	// because the libraries use the last field `block`.
	const inFront = (token: Uint8Array, other: Uint8Array): Uint8Array => {
		const [auth, oAuth] = [content(token, 0), content(other, 0)];
		const block = content(other, oAuth.from);
		const signed = Uint8Array.from([...field(1, other.slice(block.from, block.to)), ...token.slice(auth.from, auth.to)]);
		return Uint8Array.from([...field(2, signed), ...token.slice(auth.to)]);
	};
	const h = (p: Uint8Array) => `hex:${toHex(p)}`;
	const u: Record<string, Uint8Array> = {
		u_p2: custom(rootA, `holder(${h(P2)}); right("echo");`),
		u_group: custom(rootA, `holder(${h(P1)}); group("guests");`),
		u_arg: custom(rootA, `holder(${h(P1)}); right("echo"); check if arg(0, "a");`),
	};
	// The blocks in front come from a root that nobody trusts.
	u.u_p2_front = inFront(u.u_p2!, custom(rootB, `holder(${h(P1)}); right("echo");`));
	u.u_group_front = inFront(u.u_group!, custom(rootB, `holder(${h(P1)}); group("zone:ch");`));
	u.u_arg_front = inFront(u.u_arg!, custom(rootB, `holder(${h(P1)}); right("echo");`));
	const plans: Array<{ name: string; steps: Array<[string, string] | ReturnType<typeof call> | { peer: string; time: string }> }> = [
		{ name: "Unsigned block in front: holder and groups (8.2)", steps: [add("P1", "u_p2"), add("P1", "u_p2_front"), add("P1", "u_group_front"), { peer: "P1", time: T1 }, add("P1", "u_group"), { peer: "P1", time: later(61) }] },
		{ name: "Unsigned block in front: check on an argument (8.2)", steps: [add("P1", "u_arg_front"), call("P1", "echo", T1, ["a"]), add("P1", "u_arg"), call("P1", "echo", later(61), ["a"]), call("P1", "echo", later(61), ["b"])] },
	];
	const scen: Array<Record<string, unknown>> = [];
	for (const plan of plans) {
		const az = await createAuthorizer({ profile: "classic", node: NODE, roots: [rootA.rootId], access: parseAccess(ACCESS), limits: { timeMs: 1000, tokensPerPeer: 8 } });
		const steps = plan.steps.map((st) => {
			if (Array.isArray(st)) return { add: { peer: st[0], token: st[1] }, expect: addToken(az, hexPeer[st[0]]!, { token: u[st[1]]! }) };
			if ("method" in st) return { call: { peer: st.p, method: st.method, kind: st.kind, args: toHex(encodeValue(st.args)), time: st.time }, expect: shownDecision(authorize(az, { peer: hexPeer[st.p]!, method: st.method, kind: st.kind, args: st.args, now: new Date(st.time) })) };
			return { groups: { peer: st.peer, time: st.time }, expect: peerGroups(az, hexPeer[st.peer]!, new Date(st.time)) };
		});
		scen.push({ name: plan.name, profile: "classic", roots: [toHex(rootA.rootId)], tokensPerPeer: 8, steps });
	}
	const names = new Set(scen.map((x) => x.name));
	old.scenarios = [...old.scenarios.filter((x) => !names.has(x.name)), ...(scen as typeof old.scenarios)];
	for (const [k, t] of Object.entries(u)) old.tokens[k] = { token: toHex(t) };
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	console.log(`authorizer.json: ${scen.length} scenarios with unsigned blocks, ${Object.keys(u).length} tokens`);
	process.exit(0);
}

if (process.argv.includes("--groups")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as { tokens: Record<string, { token: string }>; scenarios: Array<{ name: string } & Record<string, unknown>>; tokenGroups?: unknown } & Record<string, unknown>;
	const h = (p: Uint8Array) => `hex:${toHex(p)}`;
	const issue = async (root: typeof rootA, holder: Uint8Array, groups: string[], expires = EXP, rights?: string[]) => (await issueToken(root, { holder, groups, expires, ...(rights ? { rights } : {}) })).token;
	const g: Record<string, Uint8Array> = {
		g_ch: await issue(rootA, P1, ["zone:ch"]),
		// "admin" and "node" are fixed symbols of Biscuit (no entry in the block's symbol table).
		g_multi: await issue(rootA, P1, ["zone:eu", "org:klinik-nord", "admin", "node"], EXP, ["echo"]),
		g_p2: await issue(rootA, P2, ["zone:de"]),
		g_expired: await issue(rootA, P1, ["zone:us"], new Date("2026-06-01T00:00:00Z")),
		g_root_b: await issue(rootB, P1, ["zone:at"]),
		g_without: await issue(rootA, P1, [], EXP, ["echo"]),
		// A check on the method never holds without the fact `method`: no groups (GZ4).
		g_only_echo: await attenuateToken(await issue(rootA, P1, ["zone:it"]), rootA.rootId, { only: ["echo"] }),
		g_until: custom(rootA, `holder(${h(P1)}); group("zone:fr");`, ["check if time($t), $t < 2027-01-15T00:00:00Z;"]),
		g_node: custom(rootA, `holder(${h(P1)}); group("zone:nl"); check if node(${h(NODE)});`),
		g_other_node: custom(rootA, `holder(${h(P1)}); group("zone:be"); check if node(${h(P3)});`),
		// Groups from an attenuation block or from a rule do not count (GZ3).
		g_block: custom(rootA, `holder(${h(P1)}); right("echo");`, ['group("zone:ch");']),
		g_rule: custom(rootA, `holder(${h(P1)}); right("zone:li"); group($x) <- right($x);`),
		g_terms: custom(rootA, `holder(${h(P1)}); right("echo"); group(1); group("zone:a", "zone:b"); group(hex:00);`),
		g_bomb: custom(rootA, `holder(${h(P1)}); group("zone:pl");\n${Array.from({ length: 40 }, (_, i) => `a(${i});`).join("\n")}\np($x, $y, $z) <- a($x), a($y), a($z);`),
	};
	const later = (s: number) => new Date(Date.parse(T1) + s * 1000).toISOString().replace(/\.000Z$/, "Z");
	type GStep = [string, string] | { peer: string; time: string; roots?: typeof rootA[] } | { revoke: string[] };
	const gplans: Array<{ name: string; roots: typeof rootA[]; limits?: { facts: number; iterations: number; timeMs: number }; steps: GStep[] }> = [
		{
			name: "Groups of a peer (4e.6)",
			roots: [rootA, rootB],
			steps: [
				{ peer: "P1", time: T1 },
				add("P1", "g_without"), { peer: "P1", time: T1 },
				add("P1", "g_ch"), { peer: "P1", time: T1 }, { peer: "P1", time: later(30) }, { peer: "P2", time: T1 },
				add("P1", "g_multi"), add("P1", "g_expired"), { peer: "P1", time: later(30) }, { peer: "P1", time: later(61) },
				add("P1", "g_p2"), add("P2", "g_p2"), { peer: "P2", time: T1 },
				add("P1", "g_root_b"), { peer: "P1", time: T1 }, { peer: "P1", time: T1, roots: [rootA] }, { peer: "P1", time: T1, roots: [rootB] }, { peer: "P1", time: T1, roots: [] },
				{ revoke: [toHex((await inspectToken(g.g_ch!, rootA.rootId)).blocks[0]!.revocationId)] }, { peer: "P1", time: T1 },
			],
		},
		{
			name: "Groups: checks, attenuation and other facts (4e.6)",
			roots: [rootA],
			steps: [
				add("P1", "g_only_echo"), add("P1", "g_until"), add("P1", "g_node"), add("P1", "g_other_node"), add("P1", "g_block"), add("P1", "g_rule"), add("P1", "g_terms"),
				{ peer: "P1", time: T1 }, { peer: "P1", time: "2027-01-16T00:00:00Z" },
			],
		},
		{
			// A token at a run limit gives no groups, and nothing is cached.
			name: "Groups: time limit exceeded (4e.6)",
			roots: [rootA],
			limits: { facts: 1_000_000, iterations: 1_000_000, timeMs: 0 },
			steps: [add("P1", "g_bomb"), { peer: "P1", time: T1 }, { peer: "P1", time: T1 }],
		},
	];
	const tok = (name: string): TokenBundle => (g[name] ? { token: g[name]! } : { token: fromHex(old.tokens[name]!.token) });
	const scen: Array<Record<string, unknown>> = [];
	for (const plan of gplans) {
		const az = await createAuthorizer({ profile: "classic", node: NODE, roots: plan.roots.map((r) => r.rootId), access: parseAccess(ACCESS), limits: { timeMs: 1000, ...plan.limits, tokensPerPeer: 8 } });
		const steps: unknown[] = [];
		for (const st of plan.steps) {
			if (Array.isArray(st)) steps.push({ add: { peer: st[0], token: st[1] }, expect: addToken(az, hexPeer[st[0]]!, tok(st[1])) });
			else if ("revoke" in st) {
				revoke(az, st.revoke.map(fromHex));
				steps.push({ revoke: st.revoke });
			} else {
				const r = st.roots?.map((x) => x.rootId);
				steps.push({ groups: { peer: st.peer, time: st.time, ...(r ? { roots: r.map(toHex) } : {}) }, expect: peerGroups(az, hexPeer[st.peer]!, new Date(st.time), r) });
			}
		}
		scen.push({ name: plan.name, profile: "classic", roots: plan.roots.map((r) => toHex(r.rootId)), tokensPerPeer: 8, ...(plan.limits ? { limits: plan.limits } : {}), steps });
	}
	const names = new Set(scen.map((x) => x.name));
	old.scenarios = [...old.scenarios.filter((x) => !names.has(x.name)), ...(scen as typeof old.scenarios)];
	for (const k of Object.keys(old.tokens)) if (k.startsWith("g_")) delete old.tokens[k];
	for (const [k, t] of Object.entries(g)) old.tokens[k] = { token: toHex(t) };
	old.tokenGroups = Object.entries(g).map(([name, t]) => ({ token: name, groups: tokenGroups(t) }));
	const comment = old.comment as string[];
	const note = "groups: groups of a peer (4e.6, PLANUNG GZ3–GZ6) at time, roots narrows down (trustGroupsFrom); expects groups (sorted) and cached (60 s, not after a run limit). tokenGroups: group facts of the authority block, read from the protobuf without evaluation.";
	if (!comment.includes(note)) comment.splice(comment.length - 1, 0, note);
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	console.log(`authorizer.json: ${scen.length} group scenarios, ${Object.keys(g).length} tokens`);
	process.exit(0);
}

type Old = { tokens: Record<string, { token: string; seal?: string; root_pq_key?: string }>; scenarios: Array<{ name: string } & Record<string, unknown>> } & Record<string, unknown>;

if (process.argv.includes("--busy")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as Old;
	// One check over 200^3 combinations, added by the holder: far more than any time limit.
	const facts = Array.from({ length: 200 }, (_, i) => `a(${i});`).join("\n");
	const slow = custom(rootA, `holder(hex:${toHex(P1)}); right("echo"); right("slow.only");`, [`${facts}\ncheck if a($x), a($y), a($z), $x - $y - $z === 9999;`]);
	const bundles: Record<string, TokenBundle> = { slow: { token: slow }, basis: { token: fromHex(old.tokens["basis"]!.token) } };
	const limits = { facts: 1000, iterations: 100, timeMs: 50 };
	const name = "A check that takes too long: busy, not forbidden (HL1)";
	const az = await createAuthorizer({ profile: "classic", node: NODE, roots: [rootA.rootId], access: parseAccess(ACCESS), limits: { ...limits, tokensPerPeer: 8 } });
	const steps: Step[] = [];
	for (const s of [add("P1", "slow"), call("P1", "echo"), call("P1", "slow.only"), add("P1", "basis"), call("P1", "echo"), call("P1", "echo"), call("P1", "slow.only")]) {
		if (Array.isArray(s)) steps.push({ add: { peer: s[0]!, token: s[1]! }, expect: addToken(az, hexPeer[s[0]!]!, bundles[s[1]!]!) });
		else steps.push({ call: { peer: s.p, method: s.method, kind: s.kind, args: toHex(encodeValue(s.args)), time: s.time }, expect: shownDecision(authorize(az, { peer: hexPeer[s.p]!, method: s.method, kind: s.kind, args: s.args, now: new Date(s.time) })) });
	}
	old.tokens["slow"] = { token: toHex(slow) };
	const made = { name, profile: "classic", roots: [toHex(rootA.rootId)], tokensPerPeer: 8, limits, steps };
	const at = old.scenarios.findIndex((x) => x.name === name);
	if (at < 0) old.scenarios.push(made);
	else old.scenarios[at] = made;
	const mark = (scenario: string, busy: boolean | null) => {
		for (const s of old.scenarios.find((x) => x.name === scenario)!["steps"] as Step[]) if ("call" in s) s.expect = { ...s.expect, busy };
	};
	mark("Time limit exceeded (no cache)", true);
	mark("Precheck and expensive tokens", null); // biscuit-go counts the facts only after the whole rule
	const comment = old["comment"] as string[];
	const line = comment.findIndex((x) => x.startsWith("call: "));
	comment[line] = "call: args as CBOR (hex); expects allow, cached (decision from the cache, 60 s, not with arg) and busy (429 instead of 403: a check took too long, 8.5; missing = false, null = depends on the library: too many facts or too long). The limit of such checks per peer (9.2) does not count here: reset it before each call.";
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	console.log(`authorizer.json: ${steps.map((x) => ("expect" in x ? JSON.stringify(x.expect) : "")).join(" ")}`);
	process.exit(0);
}

if (process.argv.includes("--own-facts")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as Old;
	const access = `${ACCESS}\ngroup_right("org:x", "echo");\ngroup_prefix("org:x", "chat.");\ngroup_right("other", "vault.read");`;
	const h = (p: Uint8Array) => `hex:${toHex(p)}`;
	const again = custom(rootA, `holder(${h(P1)}); right("echo");`);
	// The same fields in another order, and the length of the first one with one byte more than it needs.
	const [first, rest] = ((): [Uint8Array, Uint8Array] => {
		const n = (again[1]! & 0x7f) | (again[2]! << 7);
		if (again[0] !== 0x12 || again[1]! < 0x80 || again[2]! > 0x7f) throw new Error("the first field is not as expected");
		return [again.slice(0, 3 + n), again.slice(3 + n)];
	})();
	const f: Record<string, Uint8Array> = {
		f_prefix: custom(rootB, `holder(${h(P1)}); group("org:x"); group_prefix("org:x", "");`),
		f_right: custom(rootB, `holder(${h(P1)}); group("org:x"); group_right("org:x", "vault.read"); group_right("org:x", "status");`),
		f_method: custom(rootB, `holder(${h(P2)}); group("org:x"); method("echo"); method("chat.send");`),
		f_rule: custom(rootB, `holder(${h(P3)}); group("org:x"); group_right("org:x", $m) <- method($m); group_prefix($g, "") <- group($g); right($m) <- method($m);`),
		f_same: again,
		f_same_order: Uint8Array.from([...rest, ...first]),
		f_same_length: Uint8Array.from([first[0]!, first[1]!, first[2]! | 0x80, 0, ...first.slice(3), ...rest]),
		f_arg: custom(rootA, `holder(${h(P2)}); right("chat.send"); check if arg(0, $k), {hex:aa01, hex:bb02}.contains($k);`),
		f_negative: custom(rootA, `holder(${h(P2)}); right("echo"); check if arg(0, $n), 0 - $n === 7;`),
	};
	const scope: RootScope = { prefixes: ["compute."], groups: ["org:x"] };
	const scoped = (p: string) => ["echo", "chat.send", "vault.read", "status", "admin.status", "compute.start"].map((m) => call(p, m));
	const empty = [new Uint8Array()];
	const plans: Array<{ name: string; scoped: boolean; steps: Array<[string, string] | ReturnType<typeof call> | { revoke: string }> }> = [
		{ name: "A restricted root gives itself nothing with facts of its own (TK1)", scoped: true, steps: [add("P1", "f_prefix"), add("P1", "f_right"), ...scoped("P1"), add("P2", "f_method"), ...scoped("P2"), add("P3", "f_rule"), ...scoped("P3")] },
		{ name: "Empty bytes as an argument (TK2)", scoped: false, steps: [add("P1", "f_same"), call("P1", "echo", T1, empty), add("P2", "f_arg"), call("P2", "chat.send", T1, empty), call("P2", "chat.send", T1, [fromHex("aa01")])] },
		{ name: "Negative numbers as an argument (TK2)", scoped: false, steps: [add("P1", "f_same"), call("P1", "echo", T1, [-7]), add("P2", "f_negative"), call("P2", "echo", T1, [-7]), call("P2", "echo", T1, [-8]), call("P2", "echo", T1, [7])] },
		{ name: "The same token with other bytes (TK6)", scoped: false, steps: [add("P1", "f_same"), add("P1", "f_same_order"), add("P1", "f_same_length"), call("P1", "echo"), { revoke: "f_same" }, call("P1", "echo"), add("P1", "f_same_order"), add("P1", "f_same_length")] },
	];
	const made = [];
	for (const plan of plans) {
		const roots = [toHex(rootA.rootId), ...(plan.scoped ? [toHex(rootB.rootId)] : [])];
		const az = await createAuthorizer({ profile: "classic", node: NODE, roots: roots.map(fromHex), access: parseAccess(access), limits: { timeMs: 1000, tokensPerPeer: 8 } });
		if (plan.scoped) setRootScope(az, rootB.rootId, scope);
		const steps: Step[] = [];
		for (const s of plan.steps) {
			if (Array.isArray(s)) steps.push({ add: { peer: s[0], token: s[1] }, expect: addToken(az, hexPeer[s[0]]!, { token: f[s[1]]! }) });
			else if ("revoke" in s) {
				const id = (await inspectToken(f[s.revoke]!, rootA.rootId)).blocks[0]!.revocationId;
				revoke(az, [id]);
				steps.push({ revoke: [toHex(id)] });
			} else steps.push({ call: { peer: s.p, method: s.method, kind: s.kind, args: toHex(encodeValue(s.args)), time: s.time }, expect: shownDecision(authorize(az, { peer: hexPeer[s.p]!, method: s.method, kind: s.kind, args: s.args, now: new Date(s.time) })) });
		}
		made.push({ name: plan.name, profile: "classic", roots, ...(plan.scoped ? { scopes: [{ root: toHex(rootB.rootId), scope }] } : {}), tokensPerPeer: 8, access, steps });
	}
	old.scenarios = [...old.scenarios.filter((x) => !plans.some((p) => p.name === x.name)), ...made];
	for (const [k, t] of Object.entries(f)) old.tokens[k] = { token: toHex(t) };
	const time = "2027-01-01T00:00:00Z";
	const name = "empty bytes";
	const args: Value[] = [new Uint8Array(), "a", new Uint8Array(1)];
	const azF = await createAuthorizer({ profile: "classic", node: NODE, roots: [] });
	const fact = { name, peer: toHex(P1), method: "echo", kind: 0, args: toHex(encodeValue(args)), time, facts: callFacts(azF, { peer: P1, method: "echo", kind: 0, args, now: new Date(time) }) ?? null };
	old["facts"] = [...(old["facts"] as Array<{ name: string }>).filter((x) => x.name !== name), fact];
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	for (const m of made) console.log(`${m.name}: ${m.steps.map((x) => ("call" in x ? `${x.call.method}=${(x.expect as { allow: boolean }).allow}` : "expect" in x ? x.expect : "revoke")).join(" ")}`);
	process.exit(0);
}

if (process.argv.includes("--extend-days")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as { tokens: Record<string, { token: string }>; scenarios: Array<{ name: string } & Record<string, unknown>>; comment: string[] } & Record<string, unknown>;
	const DAY = 86_400;
	const to = (days: number, s = 0) => `check if time($t), $t < ${later(days * DAY + s)};`;
	const mine = (code: string, blocks: string[] = []) => custom(rootB, `holder(hex:${toHex(P1)}); group("org:x"); ${code}`, blocks);
	const d: Record<string, Uint8Array> = {
		// ends exactly at the limit of 7 days and the 5 minutes for the clocks, and one second later
		d_in: mine(`right("compute.in"); ${to(7, 300)}`),
		d_out: mine(`right("compute.out"); ${to(7, 301)}`),
		d_none: mine('right("compute.none");'),
		// shortened by the holder with a block of its own: only what the root has signed counts
		d_short: mine(`right("compute.short"); ${to(90)}`, [to(5)]),
		d_equal: mine(`right("compute.equal"); check if time($t), $t <= ${later(6 * DAY)};`),
		// an expiry in a text is none
		d_text: mine(`right("compute.text"); note("${to(5).replaceAll('"', "")}"); ${to(90)}`),
		// only for one method: the question whether the token holds at all says no both times
		d_method: mine(`right("compute.method"); check if method("compute.method"); ${to(90)}`),
	};
	const scope: RootScope = { prefixes: ["compute."], groups: ["org:x"], maxDays: 7 };
	const free: RootScope = { prefixes: ["compute."], groups: ["org:x"] };
	const all = (time: string) => Object.keys(d).map((k) => call("P1", k.replace("d_", "compute."), time));
	type DStep = [string, string] | ReturnType<typeof call> | { scope: RootScope | null } | { groups: string };
	const steps: unknown[] = [];
	const run = async (name: string, plan: DStep[]) => {
		const az = await createAuthorizer({ profile: "classic", node: NODE, roots: [rootA.rootId, rootB.rootId], access: [], limits: { timeMs: 1000, tokensPerPeer: 8 } });
		setRootScope(az, rootB.rootId, scope);
		for (const s of plan) {
			if (Array.isArray(s)) steps.push({ add: { peer: s[0], token: s[1] }, expect: addToken(az, hexPeer[s[0]]!, { token: d[s[1]]! }) });
			else if ("groups" in s) steps.push({ groups: { peer: "P1", time: s.groups }, expect: peerGroups(az, P1, new Date(s.groups)) });
			else if ("scope" in s) {
				setRootScope(az, rootB.rootId, s.scope);
				steps.push({ scope: { root: toHex(rootB.rootId), scope: s.scope } });
			} else steps.push({ call: { peer: s.p, method: s.method, kind: s.kind, args: toHex(encodeValue(s.args)), time: s.time }, expect: shownDecision(authorize(az, { peer: P1, method: s.method, kind: s.kind, args: s.args, now: new Date(s.time) })) });
		}
		return { name, profile: "classic", roots: [toHex(rootA.rootId), toHex(rootB.rootId)], scopes: [{ root: toHex(rootB.rootId), scope }], tokensPerPeer: 8, access: "", steps };
	};
	const made = await run("Tokens of a root only for so many days (MD1)", [
		add("P1", "d_out"), add("P1", "d_none"), add("P1", "d_text"), add("P1", "d_method"), { groups: T1 },
		add("P1", "d_in"), add("P1", "d_short"), add("P1", "d_equal"), { groups: T1 },
		...all(T1),
		// a day later two more end within 7 days or have ended
		...all(later(DAY)), ...all(later(6 * DAY)),
		{ scope: free }, ...all(T1), { scope }, ...all(T1),
	]);
	old.scenarios = [...old.scenarios.filter((x) => x.name !== made.name), made];
	for (const [k, t] of Object.entries(d)) old.tokens[k] = { token: toHex(t) };
	const note = "maxDays in a scope (PLANUNG MD1): a token of this root counts only if it ends within so many days and 5 minutes.";
	if (!old.comment.includes(note)) old.comment.splice(old.comment.length - 1, 0, note);
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	console.log((steps as Array<{ call?: { method: string; time: string }; expect?: { allow?: boolean; groups?: string[] } | string }>).map((x) => (x.call ? `${x.call.time.slice(8, 10)} ${x.call.method}=${(x.expect as { allow: boolean }).allow}` : JSON.stringify(x))).join("\n"));
	process.exit(0);
}

if (process.argv.includes("--extend-scope")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as Old;
	const rootS = createRoot(new Uint8Array(32).fill(10), "classic");
	const access = `${ACCESS}\ngroup_right("chat", "chat.send");\ngroup_prefix("chat", "chat.");\ngroup_right("chat", "admin.status");\ngroup_right("other", "other.x");`;
	const until = "check if time($t), $t < 2027-03-01T00:00:00Z;";
	const extra: Record<string, TokenBundle> = {
		// Groups chat and other, right and right_prefix(""), only at this node (EL13).
		scope_chat: { token: custom(rootS, `holder(hex:${toHex(P1)}); group("chat"); group("other"); right("echo"); right_prefix(""); check if node(hex:${toHex(NODE)}); ${until}`) },
		scope_prefix: { token: custom(rootS, `holder(hex:${toHex(P2)}); right_prefix(""); right("chat.send"); ${until}`) },
		scope_other_node: { token: custom(rootS, `holder(hex:${toHex(P3)}); group("chat"); check if node(hex:${toHex(P2)}); ${until}`) },
	};
	// Roots with a scope in the unified form (PLANUNG ZB1): only rights over groups, no direct ones.
	const chatOnly: RootScope = { prefixes: [], groups: ["chat"] };
	const plans: Array<{ name: string; roots: string[]; scopes: Array<{ root: string; scope: RootScope }>; steps: Array<[string, string] | [string, string, "call"]> }> = [
		{
			name: "Root with a scope (EL3)",
			roots: [toHex(rootA.rootId), toHex(rootS.rootId)],
			scopes: [{ root: toHex(rootS.rootId), scope: chatOnly }],
			steps: [
				["P1", "scope_chat"], ["P2", "scope_prefix"], ["P3", "scope_other_node"],
				["P1", "chat.send", "call"], ["P1", "chat.read", "call"], ["P1", "admin.status", "call"], ["P1", "admin.roots.add", "call"], ["P1", "other.x", "call"], ["P1", "echo", "call"], ["P1", "status", "call"],
				["P2", "chat.send", "call"], ["P2", "echo", "call"], ["P3", "chat.send", "call"],
			],
		},
		{
			name: "The same tokens, root without a scope",
			roots: [toHex(rootS.rootId)],
			scopes: [],
			steps: [["P1", "scope_chat"], ["P2", "scope_prefix"], ["P3", "scope_other_node"], ["P1", "chat.send", "call"], ["P1", "admin.status", "call"], ["P1", "other.x", "call"], ["P1", "echo", "call"], ["P2", "echo", "call"], ["P3", "chat.send", "call"]],
		},
	];
	const made = [];
	for (const plan of plans) {
		const az = await createAuthorizer({ profile: "classic", node: NODE, roots: plan.roots.map(fromHex), access: parseAccess(access), limits: { timeMs: 1000, tokensPerPeer: 8 } });
		for (const x of plan.scopes) setRootScope(az, fromHex(x.root), x.scope);
		const steps: Step[] = [];
		for (const s of plan.steps) {
			if (s.length === 2) steps.push({ add: { peer: s[0], token: s[1] }, expect: addToken(az, hexPeer[s[0]]!, extra[s[1]]!) });
			else {
				const d = authorize(az, { peer: hexPeer[s[0]]!, method: s[1], kind: 0, args: [], now: new Date(T1) });
				steps.push({ call: { peer: s[0], method: s[1], kind: 0, args: toHex(encodeValue([])), time: T1 }, expect: shownDecision(d) });
			}
		}
		made.push({ name: plan.name, profile: "classic", roots: plan.roots, ...(plan.scopes.length ? { scopes: plan.scopes } : {}), tokensPerPeer: 8, access, steps });
	}
	old.scenarios = [...old.scenarios.filter((x) => !plans.some((p) => p.name === x.name)), ...made];
	for (const [k, t] of Object.entries(extra)) old.tokens[k] = { token: toHex(t.token) };
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	console.log(`authorizer.json extended: ${made.map((m) => m.steps.map((x) => ("call" in x ? (x.expect as { allow: boolean }).allow : "expect" in x ? x.expect : "")).join(" ")).join(" | ")}`);
	process.exit(0);
}

if (process.argv.includes("--extend")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as { tokens: Record<string, { token: string; seal?: string; root_pq_key?: string }>; scenarios: Array<{ name: string } & Record<string, unknown>> } & Record<string, unknown>;
	const get = (k: string): TokenBundle => {
		const t = old.tokens[k]!;
		return { token: fromHex(t.token), ...(t.seal ? { seal: fromHex(t.seal) } : {}), ...(t.root_pq_key ? { rootPqKey: fromHex(t.root_pq_key) } : {}) };
	};
	const pqBasis = get("pq_basis");
	const other = createRoot(new Uint8Array(32).fill(9), "pq");
	const extra: Record<string, TokenBundle> = {
		// Key of another root: does not match the hash in the root ID (8.11).
		pq_wrong_key: { ...pqBasis, rootPqKey: other.mldsa!.publicKey },
		// Attenuation does not change block 0: the seal of the original stays valid (8.11).
		pq_attenuated: { ...pqBasis, token: await attenuateToken(pqBasis.token, rootQ.rootId, { only: ["echo"] }) },
	};
	const az = await createAuthorizer({ profile: "pq", node: NODE, roots: [rootQ.rootId], access: parseAccess(ACCESS), limits: { timeMs: 1000, tokensPerPeer: 8 } });
	const steps: Step[] = [];
	for (const [peerName, name] of [["P1", "pq_wrong_key"], ["P1", "pq_attenuated"]] as const) steps.push({ add: { peer: peerName, token: name }, expect: addToken(az, hexPeer[peerName]!, extra[name]!) });
	for (const m of ["echo", "status"]) {
		const d = authorize(az, { peer: P1, method: m, kind: 0, args: [], now: new Date(T1) });
		steps.push({ call: { peer: "P1", method: m, kind: 0, args: toHex(encodeValue([])), time: T1 }, expect: shownDecision(d) });
	}
	const name = "Profile pq: wrong key, attenuated copy";
	old.scenarios = [...old.scenarios.filter((x) => x.name !== name), { name, profile: "pq", roots: [toHex(rootQ.rootId)], tokensPerPeer: 8, steps }];
	for (const [k, t] of Object.entries(extra)) old.tokens[k] = { token: toHex(t.token), ...(t.seal ? { seal: toHex(t.seal) } : {}), ...(t.rootPqKey ? { root_pq_key: toHex(t.rootPqKey) } : {}) };
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	console.log(`authorizer.json extended: ${steps.map((x) => ("expect" in x ? JSON.stringify(x.expect) : "")).join(" ")}`);
	process.exit(0);
}

const plans: Array<{ name: string; profile: Profile; roots: typeof rootA[]; tokensPerPeer?: number; limits?: { facts: number; iterations: number; timeMs: number }; access?: string; steps: Array<[string, string] | ReturnType<typeof call> | { revoke: string[] }> }> = [
	{
		name: "Matrix per 8.5 (classic)",
		profile: "classic",
		roots: [rootA],
		steps: [
			add("P1", "basis"), add("P1", "basis"), add("P2", "p2"), add("P1", "foreign_root"), add("P1", "expired"),
			call("P1", "echo"), call("P1", "contacts.list"), call("P1", "status"), call("P1", "admin.users"), call("P1", "foreign"),
			call("P1", "Contacts.list"), call("P1", "contacts list"), call("P2", "echo"), call("P2", "contacts.list"), call("P3", "echo"),
			call("P1", "echo", later(30)), call("P1", "echo", later(61)),
			add("P2", "basis"), call("P2", "contacts.list", later(120)),
			// 8.5: A decision is kept for up to 60 s, but not beyond the end of the token (PLANUNG RE3).
			call("P1", "echo", "2027-02-28T23:59:59Z"), call("P1", "echo", "2027-03-01T00:00:30Z"), call("P1", "echo", "2027-03-01T00:01:00Z"),
		],
	},
	{
		name: "Several tokens, limit per peer",
		profile: "classic",
		roots: [rootA],
		tokensPerPeer: 3,
		steps: [add("P1", "expired"), add("P1", "second"), call("P1", "echo"), add("P1", "basis"), add("P1", "p2"), call("P1", "echo", later(61)), call("P1", "lb.addrs"), call("P1", "contacts.list")],
	},
	{
		name: "Attenuation from 8.6 with arg (no cache)",
		profile: "classic",
		roots: [rootA],
		steps: [
			add("P1", "att86"), call("P1", "echo"), call("P1", "echo"),
			call("P1", "contacts.put", T1, [fromHex("aa01"), "x"]), call("P1", "contacts.put", T1, [fromHex("cccc")]), call("P1", "contacts.put", T1, []),
			call("P1", "contacts.put", T1, ["aa01"]), call("P1", "contacts.list"), call("P1", "lb.addrs"), call("P1", "echo", "2027-01-16T00:00:00Z"),
		],
	},
	{
		name: "Precheck and expensive tokens",
		profile: "classic",
		roots: [rootA],
		steps: [add("P1", "large"), add("P1", "nine"), add("P1", "version6"), add("P1", "garbage"), add("P1", "array"), add("P1", "bomb"), call("P1", "echo"), call("P1", "echo")],
	},
	{
		name: "Edge cases of evaluation",
		profile: "classic",
		roots: [rootA],
		access: `${ACCESS}\n${Array.from({ length: 2000 }, (_, i) => `group_right("g${i}", "m${i}");`).join("\n")}`,
		steps: [add("P1", "basis"), call("P1", "status"), call("P1", "admin.x"), add("P2", "join"), call("P2", "echo"), add("P3", "many_facts"), call("P3", "echo")],
	},
	{
		// The time limit depends on the load: a denial because of it is not cached.
		name: "Time limit exceeded (no cache)",
		profile: "classic",
		roots: [rootA],
		limits: { facts: 1_000_000, iterations: 1_000_000, timeMs: 0 },
		steps: [add("P1", "bomb"), call("P1", "echo"), call("P1", "echo")],
	},
	{
		name: "Revocation clears the cache",
		profile: "classic",
		roots: [rootA],
		steps: [add("P1", "basis"), add("P1", "second"), call("P1", "echo"), call("P1", "echo"), { revoke: [await rev0("basis")] }, call("P1", "echo"), call("P1", "lb.addrs"), add("P1", "basis"), add("P1", "att86")],
	},
	{
		name: "Profile pq: seal",
		profile: "pq",
		roots: [rootQ],
		steps: [
			add("P1", "pq_without_key"), add("P1", "pq_basis"), add("P1", "pq_without_key"), add("P1", "pq_without_seal"), add("P1", "pq_wrong_seal"), add("P1", "basis"),
			call("P1", "echo"), call("P1", "contacts.list"), call("P1", "status"),
		],
	},
];

const scenarios: Scenario[] = [];
for (const plan of plans) {
	const tokensPerPeer = plan.tokensPerPeer ?? 8;
	const az = await createAuthorizer({ profile: plan.profile, node: NODE, roots: plan.roots.map((r) => r.rootId), access: parseAccess(plan.access ?? ACCESS), limits: { timeMs: 1000, ...plan.limits, tokensPerPeer } });
	const steps: Step[] = [];
	for (const s of plan.steps) {
		if (Array.isArray(s)) steps.push({ add: { peer: s[0], token: s[1] }, expect: addToken(az, hexPeer[s[0]]!, tokens[s[1]]!) });
		else if ("revoke" in s) {
			revoke(az, s.revoke.map(fromHex));
			steps.push({ revoke: s.revoke });
		} else {
			const d = authorize(az, { peer: hexPeer[s.p]!, method: s.method, kind: s.kind, args: s.args, now: new Date(s.time) });
			steps.push({ call: { peer: s.p, method: s.method, kind: s.kind, args: toHex(encodeValue(s.args)), time: s.time }, expect: shownDecision(d) });
		}
	}
	scenarios.push({ name: plan.name, profile: plan.profile, roots: plan.roots.map((r) => toHex(r.rootId)), tokensPerPeer, ...(plan.limits ? { limits: plan.limits } : {}), ...(plan.access ? { access: plan.access } : {}), steps });
}

// Facts of a call (8.3) as text.
const azF = await createAuthorizer({ profile: "classic", node: NODE, roots: [rootA.rootId] });
const factCases: Array<[string, string, number, Value[], string]> = [
	["types", "contacts.put", 0, ["hi", 5, -7, true, false, fromHex("00ff"), 1.5, null, ["x"], 'a"b', "grüße", "", 9223372036854775808n, -9223372036854775808n, -9223372036854775807n, "a\\b", "z\n"], "2027-01-01T00:00:00.789Z"],
	["more than 16 arguments", "echo", 2, Array.from({ length: 20 }, (_, i) => i), "2027-01-01T12:34:56Z"],
	["method name with space", "a b", 0, [], "2027-01-01T00:00:00Z"],
	["empty method name", "", 0, [], "2027-01-01T00:00:00Z"],
	["method name with umlaut", "grüße", 0, [], "2027-01-01T00:00:00Z"],
	["long string", "echo", 0, ["x".repeat(1024), "y".repeat(1025)], "2027-01-01T00:00:00Z"],
	["empty bytes", "echo", 0, [new Uint8Array(), "a", new Uint8Array(1)], "2027-01-01T00:00:00Z"],
];
const facts = factCases.map(([name, method, kind, args, time]) => {
	const enc = encodeValue(args);
	const back = decodeValue(enc) as Value[];
	return { name, peer: toHex(P1), method, kind, args: toHex(enc), time, facts: callFacts(azF, { peer: P1, method, kind, args: back, now: new Date(time) }) ?? null };
});

const out = {
	comment: [
		"Authorizer (SPEC 8.3–8.5, 8.8, 8.11; PLANUNG 3.3).",
		"scenarios: a fresh authorizer each with profile, roots, access, limits; steps in order.",
		"add: result of addToken (ok, duplicate, precheck:…, root, seal, revoked, limit).",
		"call: args as CBOR (hex); expects allow, cached (decision from the cache, 60 s, not with arg) and busy (429 instead of 403: a check took too long, 8.5; missing = false, null = depends on the library: too many facts or too long). The limit of such checks per peer (9.2) does not count here: reset it before each call.",
		"revoke: revocation IDs, which count as revoked afterwards.",
		"limits of a scenario replace facts, iterations and timeMs of the file, access replaces access.",
		"facts: facts of a call as Datalog text (8.3) or null if the method name is not allowed.",
		"Generated with node examples/authorizer-vectors.ts; Biscuit signatures are random.",
	],
	node: toHex(NODE),
	peers: { P1: toHex(P1), P2: toHex(P2), P3: toHex(P3) },
	access: ACCESS,
	// timeMs 1000 instead of 5: the decisions should not depend on the load (only the scenario
	// "Time limit exceeded" sets its own limits).
	limits: { facts: 1000, iterations: 100, timeMs: 1000, tokenSize: 4096, tokenBlocks: 8 },
	tokens: Object.fromEntries(Object.entries(tokens).map(([k, t]) => [k, { token: toHex(t.token), ...(t.seal ? { seal: toHex(t.seal) } : {}), ...(t.rootPqKey ? { root_pq_key: toHex(t.rootPqKey) } : {}) }])),
	scenarios,
	facts,
};
writeFileSync(process.argv[2] ?? "../spec/vectors/authorizer.json", JSON.stringify(out, null, 2) + "\n");
console.log(`authorizer.json: ${scenarios.length} scenarios, ${scenarios.reduce((n, s) => n + s.steps.length, 0)} steps, ${facts.length} facts cases`);
