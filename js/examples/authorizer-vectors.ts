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
 *   node examples/authorizer-vectors.ts ../spec/vectors/authorizer.json --extend-scope
 *
 * adds the scenarios for roots with a scope (PLANUNG 68, EL3) the same way.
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
	type Profile,
	revoke,
	type TokenBundle,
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

const basis = (await issueToken(rootA, { holder: P1, rights: ["echo"], prefixes: ["kontakte."], groups: ["admins"], expires: EXP })).token;
const tokens: Record<string, TokenBundle> = {
	basis: { token: basis },
	second: { token: (await issueToken(rootA, { holder: P1, rights: ["lb.addrs"], expires: EXP })).token },
	p2: { token: (await issueToken(rootA, { holder: P2, rights: ["echo"], expires: EXP })).token },
	foreign_root: { token: (await issueToken(rootB, { holder: P1, rights: ["echo"], expires: EXP })).token },
	expired: { token: (await issueToken(rootA, { holder: P1, rights: ["echo"], expires: new Date("2026-06-01T00:00:00Z") })).token },
	att86: {
		token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo"); right_prefix("kontakte."); check if time($t), $t < 2027-03-01T00:00:00Z;`, [
			`check if method($m), {"echo", "lb.addrs"}.contains($m) or method("kontakte.put"), arg(0, $k), {hex:aa01, hex:bb02}.contains($k);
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
const pq2 = await issueToken(rootQ, { holder: P1, rights: ["kontakte.list"], expires: EXP }, { deterministic: true });
const pq3 = await issueToken(rootQ, { holder: P1, rights: ["status"], expires: EXP }, { deterministic: true });
Object.assign(tokens, {
	pq_basis: pq1,
	pq_without_key: { token: pq2.token, seal: pq2.seal },
	pq_without_seal: { token: pq3.token },
	pq_wrong_seal: { token: pq3.token, seal: pq1.seal, rootPqKey: pq1.rootPqKey },
});

type Step =
	| { add: { peer: string; token: string }; expect: string }
	| { call: { peer: string; method: string; kind: number; args: string; time: string }; expect: { allow: boolean; cached: boolean } }
	| { revoke: string[] };
type Scenario = { name: string; profile: Profile; roots: string[]; tokensPerPeer: number; limits?: { facts: number; iterations: number; timeMs: number }; access?: string; steps: Step[] };

const T1 = "2027-01-01T00:00:00Z";
const later = (s: number) => new Date(Date.parse(T1) + s * 1000).toISOString().replace(/\.000Z$/, "Z");
const hexPeer: Record<string, Uint8Array> = { P1, P2, P3 };
const add = (p: string, t: string): [string, string] => [p, t];
const call = (p: string, method: string, time = T1, args: Value[] = [], kind = 0) => ({ p, method, time, args, kind });
const rev0 = async (name: string) => toHex((await inspectToken(tokens[name]!.token, rootA.rootId)).blocks[0]!.revocationId);

type Old = { tokens: Record<string, { token: string; seal?: string; root_pq_key?: string }>; scenarios: Array<{ name: string } & Record<string, unknown>> } & Record<string, unknown>;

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
	const plans: Array<{ name: string; roots: Array<string | { id: string; groups: string[] }>; steps: Array<[string, string] | [string, string, "call"]> }> = [
		{
			name: "Root with a scope (EL3)",
			roots: [toHex(rootA.rootId), { id: toHex(rootS.rootId), groups: ["chat"] }],
			steps: [
				["P1", "scope_chat"], ["P2", "scope_prefix"], ["P3", "scope_other_node"],
				["P1", "chat.send", "call"], ["P1", "chat.read", "call"], ["P1", "admin.status", "call"], ["P1", "admin.roots.add", "call"], ["P1", "other.x", "call"], ["P1", "echo", "call"], ["P1", "status", "call"],
				["P2", "chat.send", "call"], ["P2", "echo", "call"], ["P3", "chat.send", "call"],
			],
		},
		{
			name: "The same tokens, root without a scope",
			roots: [toHex(rootS.rootId)],
			steps: [["P1", "scope_chat"], ["P2", "scope_prefix"], ["P3", "scope_other_node"], ["P1", "chat.send", "call"], ["P1", "admin.status", "call"], ["P1", "other.x", "call"], ["P1", "echo", "call"], ["P2", "echo", "call"], ["P3", "chat.send", "call"]],
		},
	];
	const made = [];
	for (const plan of plans) {
		const ids = plan.roots.map((r) => fromHex(typeof r === "string" ? r : r.id));
		const rootGroups = new Map(plan.roots.flatMap((r) => (typeof r === "string" ? [] : [[r.id, r.groups] as const])));
		const az = await createAuthorizer({ profile: "classic", node: NODE, roots: ids, rootGroups, access: parseAccess(access), limits: { timeMs: 1000, tokensPerPeer: 8 } });
		const steps: Step[] = [];
		for (const s of plan.steps) {
			if (s.length === 2) steps.push({ add: { peer: s[0], token: s[1] }, expect: addToken(az, hexPeer[s[0]]!, extra[s[1]]!) });
			else {
				const d = authorize(az, { peer: hexPeer[s[0]]!, method: s[1], kind: 0, args: [], now: new Date(T1) });
				steps.push({ call: { peer: s[0], method: s[1], kind: 0, args: toHex(encodeValue([])), time: T1 }, expect: d });
			}
		}
		made.push({ name: plan.name, profile: "classic", roots: plan.roots, tokensPerPeer: 8, access, steps });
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
		steps.push({ call: { peer: "P1", method: m, kind: 0, args: toHex(encodeValue([])), time: T1 }, expect: d });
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
			call("P1", "echo"), call("P1", "kontakte.list"), call("P1", "status"), call("P1", "admin.users"), call("P1", "fremd"),
			call("P1", "Kontakte.list"), call("P1", "kontakte list"), call("P2", "echo"), call("P2", "kontakte.list"), call("P3", "echo"),
			call("P1", "echo", later(30)), call("P1", "echo", later(61)),
			add("P2", "basis"), call("P2", "kontakte.list", later(120)),
			// 8.5: A decision is valid for up to 60 s, even beyond the token's expiry.
			call("P1", "echo", "2027-02-28T23:59:59Z"), call("P1", "echo", "2027-03-01T00:00:30Z"), call("P1", "echo", "2027-03-01T00:01:00Z"),
		],
	},
	{
		name: "Several tokens, limit per peer",
		profile: "classic",
		roots: [rootA],
		tokensPerPeer: 3,
		steps: [add("P1", "expired"), add("P1", "second"), call("P1", "echo"), add("P1", "basis"), add("P1", "p2"), call("P1", "echo", later(61)), call("P1", "lb.addrs"), call("P1", "kontakte.list")],
	},
	{
		name: "Attenuation from 8.6 with arg (no cache)",
		profile: "classic",
		roots: [rootA],
		steps: [
			add("P1", "att86"), call("P1", "echo"), call("P1", "echo"),
			call("P1", "kontakte.put", T1, [fromHex("aa01"), "x"]), call("P1", "kontakte.put", T1, [fromHex("cccc")]), call("P1", "kontakte.put", T1, []),
			call("P1", "kontakte.put", T1, ["aa01"]), call("P1", "kontakte.list"), call("P1", "lb.addrs"), call("P1", "echo", "2027-01-16T00:00:00Z"),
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
			call("P1", "echo"), call("P1", "kontakte.list"), call("P1", "status"),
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
			steps.push({ call: { peer: s.p, method: s.method, kind: s.kind, args: toHex(encodeValue(s.args)), time: s.time }, expect: d });
		}
	}
	scenarios.push({ name: plan.name, profile: plan.profile, roots: plan.roots.map((r) => toHex(r.rootId)), tokensPerPeer, ...(plan.limits ? { limits: plan.limits } : {}), ...(plan.access ? { access: plan.access } : {}), steps });
}

// Facts of a call (8.3) as text.
const azF = await createAuthorizer({ profile: "classic", node: NODE, roots: [rootA.rootId] });
const factCases: Array<[string, string, number, Value[], string]> = [
	["types", "kontakte.put", 0, ["hi", 5, -7, true, false, fromHex("00ff"), 1.5, null, ["x"], 'a"b', "grüße", "", 9223372036854775808n, -9223372036854775808n, -9223372036854775807n, "a\\b", "z\n"], "2027-01-01T00:00:00.789Z"],
	["more than 16 arguments", "echo", 2, Array.from({ length: 20 }, (_, i) => i), "2027-01-01T12:34:56Z"],
	["method name with space", "a b", 0, [], "2027-01-01T00:00:00Z"],
	["empty method name", "", 0, [], "2027-01-01T00:00:00Z"],
	["method name with umlaut", "grüße", 0, [], "2027-01-01T00:00:00Z"],
	["long string", "echo", 0, ["x".repeat(1024), "y".repeat(1025)], "2027-01-01T00:00:00Z"],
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
		"call: args as CBOR (hex); expects allow and cached (decision from the cache, 60 s, not with arg).",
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
