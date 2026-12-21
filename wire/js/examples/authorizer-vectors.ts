/**
 * Erzeugt vectors/authorizer.json (PLANUNG 3.3): Abläufe aus addToken, authorize und revoke
 * mit erwarteten Ergebnissen, dazu die Facts eines Aufrufs (SPEC 8.3) als Text.
 *
 *   node examples/authorizer-vectors.ts ../vectors/authorizer.json
 *
 * Biscuit-Signaturen sind zufällig; die Datei wird darum nur bei Bedarf neu erzeugt.
 *
 *   node examples/authorizer-vectors.ts ../vectors/authorizer.json --ergaenzen
 *
 * ergänzt eine vorhandene Datei um die Fälle aus `EXTRA` (aus deren Bytes gebaut, mit
 * Erwartungen aus diesem Authorizer) und lässt alles andere, wie es ist.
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

const precheck = JSON.parse(readFileSync(new URL("../../vectors/token-precheck.json", import.meta.url), "utf8")) as { precheck: Array<{ name: string; token: string }> };
const pv = (name: string) => fromHex(precheck.precheck.find((x) => x.name === name)!.token);

const basis = (await issueToken(rootA, { holder: P1, rights: ["echo"], prefixes: ["kontakte."], groups: ["admins"], expires: EXP })).token;
const tokens: Record<string, TokenBundle> = {
	basis: { token: basis },
	zweites: { token: (await issueToken(rootA, { holder: P1, rights: ["lb.addrs"], expires: EXP })).token },
	p2: { token: (await issueToken(rootA, { holder: P2, rights: ["echo"], expires: EXP })).token },
	fremder_root: { token: (await issueToken(rootB, { holder: P1, rights: ["echo"], expires: EXP })).token },
	abgelaufen: { token: (await issueToken(rootA, { holder: P1, rights: ["echo"], expires: new Date("2026-06-01T00:00:00Z") })).token },
	att86: {
		token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo"); right_prefix("kontakte."); check if time($t), $t < 2027-03-01T00:00:00Z;`, [
			`check if method($m), {"echo", "lb.addrs"}.contains($m) or method("kontakte.put"), arg(0, $k), {hex:aa01, hex:bb02}.contains($k);
check if time($t), $t < 2027-01-15T00:00:00Z;`,
		]),
	},
	// […] ist in biscuit-auth ein Array (Datalog 3.3), auch wenn der Block Version 3 trägt.
	array: { token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo");`, [`check if method($m), ["echo"].contains($m);`]) },
	join: { token: custom(rootA, `holder(hex:${toHex(P2)}); right("echo");\n${Array.from({ length: 40 }, (_, i) => `a(${i});`).join("\n")}\np(0) <- a($x), a($y);`) },
	viele_facts: { token: custom(rootA, `holder(hex:${toHex(P3)}); right("echo");\n${Array.from({ length: 300 }, (_, i) => `a(${i});`).join("\n")}`) },
	bombe: { token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo");\n${Array.from({ length: 40 }, (_, i) => `a(${i});`).join("\n")}\np($x, $y, $z) <- a($x), a($y), a($z);`) },
	neun: { token: custom(rootA, `holder(hex:${toHex(P1)}); right("echo");`, Array.from({ length: 8 }, (_, i) => `check if time($t), $t < 2027-0${(i % 9) + 1}-01T00:00:00Z;`)) },
	gross: { token: pv("4097 Byte") },
	version6: { token: pv("Einschränkung mit Version 6 (wie bei !=)") },
	muell: { token: fromHex("deadbeef") },
};
const pq1 = await issueToken(rootQ, { holder: P1, rights: ["echo"], expires: EXP }, { deterministic: true });
const pq2 = await issueToken(rootQ, { holder: P1, rights: ["kontakte.list"], expires: EXP }, { deterministic: true });
const pq3 = await issueToken(rootQ, { holder: P1, rights: ["status"], expires: EXP }, { deterministic: true });
Object.assign(tokens, {
	pq_basis: pq1,
	pq_ohne_schluessel: { token: pq2.token, seal: pq2.seal },
	pq_ohne_siegel: { token: pq3.token },
	pq_falsches_siegel: { token: pq3.token, seal: pq1.seal, rootPqKey: pq1.rootPqKey },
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

if (process.argv.includes("--ergaenzen")) {
	const file = process.argv[2]!;
	const old = JSON.parse(readFileSync(file, "utf8")) as { tokens: Record<string, { token: string; seal?: string; root_pq_key?: string }>; scenarios: Array<{ name: string } & Record<string, unknown>> } & Record<string, unknown>;
	const get = (k: string): TokenBundle => {
		const t = old.tokens[k]!;
		return { token: fromHex(t.token), ...(t.seal ? { seal: fromHex(t.seal) } : {}), ...(t.root_pq_key ? { rootPqKey: fromHex(t.root_pq_key) } : {}) };
	};
	const pqBasis = get("pq_basis");
	const other = createRoot(new Uint8Array(32).fill(9), "pq");
	const extra: Record<string, TokenBundle> = {
		// Schlüssel eines anderen Roots: passt nicht zum Hash in der Root-ID (8.11).
		pq_falscher_schluessel: { ...pqBasis, rootPqKey: other.mldsa!.publicKey },
		// Einschränkung ändert Block 0 nicht: das Siegel des Originals gilt weiter (8.11).
		pq_eingeschraenkt: { ...pqBasis, token: await attenuateToken(pqBasis.token, rootQ.rootId, { only: ["echo"] }) },
	};
	const az = await createAuthorizer({ profile: "pq", node: NODE, roots: [rootQ.rootId], access: parseAccess(ACCESS), limits: { timeMs: 1000, tokensPerPeer: 8 } });
	const steps: Step[] = [];
	for (const [peerName, name] of [["P1", "pq_falscher_schluessel"], ["P1", "pq_eingeschraenkt"]] as const) steps.push({ add: { peer: peerName, token: name }, expect: addToken(az, hexPeer[peerName]!, extra[name]!) });
	for (const m of ["echo", "status"]) {
		const d = authorize(az, { peer: P1, method: m, kind: 0, args: [], now: new Date(T1) });
		steps.push({ call: { peer: "P1", method: m, kind: 0, args: toHex(encodeValue([])), time: T1 }, expect: d });
	}
	const name = "Profil pq: falscher Schlüssel, eingeschränkte Kopie";
	old.scenarios = [...old.scenarios.filter((x) => x.name !== name), { name, profile: "pq", roots: [toHex(rootQ.rootId)], tokensPerPeer: 8, steps }];
	for (const [k, t] of Object.entries(extra)) old.tokens[k] = { token: toHex(t.token), ...(t.seal ? { seal: toHex(t.seal) } : {}), ...(t.rootPqKey ? { root_pq_key: toHex(t.rootPqKey) } : {}) };
	writeFileSync(file, JSON.stringify(old, null, 2) + "\n");
	console.log(`authorizer.json ergänzt: ${steps.map((x) => ("expect" in x ? JSON.stringify(x.expect) : "")).join(" ")}`);
	process.exit(0);
}

const plans: Array<{ name: string; profile: Profile; roots: typeof rootA[]; tokensPerPeer?: number; limits?: { facts: number; iterations: number; timeMs: number }; access?: string; steps: Array<[string, string] | ReturnType<typeof call> | { revoke: string[] }> }> = [
	{
		name: "Matrix nach 8.5 (classic)",
		profile: "classic",
		roots: [rootA],
		steps: [
			add("P1", "basis"), add("P1", "basis"), add("P2", "p2"), add("P1", "fremder_root"), add("P1", "abgelaufen"),
			call("P1", "echo"), call("P1", "kontakte.list"), call("P1", "status"), call("P1", "admin.users"), call("P1", "fremd"),
			call("P1", "Kontakte.list"), call("P1", "kontakte list"), call("P2", "echo"), call("P2", "kontakte.list"), call("P3", "echo"),
			call("P1", "echo", later(30)), call("P1", "echo", later(61)),
			add("P2", "basis"), call("P2", "kontakte.list", later(120)),
			// 8.5: Eine Entscheidung gilt bis zu 60 s, auch über den Ablauf des Tokens hinaus.
			call("P1", "echo", "2027-02-28T23:59:59Z"), call("P1", "echo", "2027-03-01T00:00:30Z"), call("P1", "echo", "2027-03-01T00:01:00Z"),
		],
	},
	{
		name: "Mehrere Tokens, Grenze pro Peer",
		profile: "classic",
		roots: [rootA],
		tokensPerPeer: 3,
		steps: [add("P1", "abgelaufen"), add("P1", "zweites"), call("P1", "echo"), add("P1", "basis"), add("P1", "p2"), call("P1", "echo", later(61)), call("P1", "lb.addrs"), call("P1", "kontakte.list")],
	},
	{
		name: "Einschränkung aus 8.6 mit arg (kein Cache)",
		profile: "classic",
		roots: [rootA],
		steps: [
			add("P1", "att86"), call("P1", "echo"), call("P1", "echo"),
			call("P1", "kontakte.put", T1, [fromHex("aa01"), "x"]), call("P1", "kontakte.put", T1, [fromHex("cccc")]), call("P1", "kontakte.put", T1, []),
			call("P1", "kontakte.put", T1, ["aa01"]), call("P1", "kontakte.list"), call("P1", "lb.addrs"), call("P1", "echo", "2027-01-16T00:00:00Z"),
		],
	},
	{
		name: "Vorprüfung und teure Tokens",
		profile: "classic",
		roots: [rootA],
		steps: [add("P1", "gross"), add("P1", "neun"), add("P1", "version6"), add("P1", "muell"), add("P1", "array"), add("P1", "bombe"), call("P1", "echo"), call("P1", "echo")],
	},
	{
		name: "Grenzfälle der Auswertung",
		profile: "classic",
		roots: [rootA],
		access: `${ACCESS}\n${Array.from({ length: 2000 }, (_, i) => `group_right("g${i}", "m${i}");`).join("\n")}`,
		steps: [add("P1", "basis"), call("P1", "status"), call("P1", "admin.x"), add("P2", "join"), call("P2", "echo"), add("P3", "viele_facts"), call("P3", "echo")],
	},
	{
		// Die Zeitgrenze hängt von der Last ab: eine Ablehnung deswegen wird nicht gespeichert.
		name: "Zeitgrenze überschritten (kein Cache)",
		profile: "classic",
		roots: [rootA],
		limits: { facts: 1_000_000, iterations: 1_000_000, timeMs: 0 },
		steps: [add("P1", "bombe"), call("P1", "echo"), call("P1", "echo")],
	},
	{
		name: "Widerruf leert den Cache",
		profile: "classic",
		roots: [rootA],
		steps: [add("P1", "basis"), add("P1", "zweites"), call("P1", "echo"), call("P1", "echo"), { revoke: [await rev0("basis")] }, call("P1", "echo"), call("P1", "lb.addrs"), add("P1", "basis"), add("P1", "att86")],
	},
	{
		name: "Profil pq: Siegel",
		profile: "pq",
		roots: [rootQ],
		steps: [
			add("P1", "pq_ohne_schluessel"), add("P1", "pq_basis"), add("P1", "pq_ohne_schluessel"), add("P1", "pq_ohne_siegel"), add("P1", "pq_falsches_siegel"), add("P1", "basis"),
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

// Facts eines Aufrufs (8.3) als Text.
const azF = await createAuthorizer({ profile: "classic", node: NODE, roots: [rootA.rootId] });
const factCases: Array<[string, string, number, Value[], string]> = [
	["Typen", "kontakte.put", 0, ["hi", 5, -7, true, false, fromHex("00ff"), 1.5, null, ["x"], 'a"b', "grüße", "", 9223372036854775808n, -9223372036854775808n, -9223372036854775807n, "a\\b", "z\n"], "2027-01-01T00:00:00.789Z"],
	["mehr als 16 Argumente", "echo", 2, Array.from({ length: 20 }, (_, i) => i), "2027-01-01T12:34:56Z"],
	["Methodenname mit Leerzeichen", "a b", 0, [], "2027-01-01T00:00:00Z"],
	["leerer Methodenname", "", 0, [], "2027-01-01T00:00:00Z"],
	["Methodenname mit Umlaut", "grüße", 0, [], "2027-01-01T00:00:00Z"],
	["langer String", "echo", 0, ["x".repeat(1024), "y".repeat(1025)], "2027-01-01T00:00:00Z"],
];
const facts = factCases.map(([name, method, kind, args, time]) => {
	const enc = encodeValue(args);
	const back = decodeValue(enc) as Value[];
	return { name, peer: toHex(P1), method, kind, args: toHex(enc), time, facts: callFacts(azF, { peer: P1, method, kind, args: back, now: new Date(time) }) ?? null };
});

const out = {
	comment: [
		"Authorizer (SPEC 8.3–8.5, 8.8, 8.11; PLANUNG 3.3).",
		"scenarios: je ein frischer Authorizer mit profile, roots, access, limits; steps der Reihe nach.",
		"add: Ergebnis von addToken (ok, duplicate, precheck:…, root, seal, revoked, limit).",
		"call: args als CBOR (hex); erwartet allow und cached (Entscheidung aus dem Cache, 60 s, nicht bei arg).",
		"revoke: Revocation-IDs, danach gelten sie als widerrufen.",
		"limits eines Ablaufs ersetzen facts, iterations und timeMs der Datei, access ersetzt access.",
		"facts: Facts eines Aufrufs als Datalog-Text (8.3) oder null, wenn der Methodenname nicht erlaubt ist.",
		"Erzeugt mit node examples/authorizer-vectors.ts; Biscuit-Signaturen sind zufällig.",
	],
	node: toHex(NODE),
	peers: { P1: toHex(P1), P2: toHex(P2), P3: toHex(P3) },
	access: ACCESS,
	// timeMs 1000 statt 5: die Entscheidungen sollen nicht von der Last abhängen (nur der Ablauf
	// „Zeitgrenze überschritten“ setzt eigene limits).
	limits: { facts: 1000, iterations: 100, timeMs: 1000, tokenSize: 4096, tokenBlocks: 8 },
	tokens: Object.fromEntries(Object.entries(tokens).map(([k, t]) => [k, { token: toHex(t.token), ...(t.seal ? { seal: toHex(t.seal) } : {}), ...(t.rootPqKey ? { root_pq_key: toHex(t.rootPqKey) } : {}) }])),
	scenarios,
	facts,
};
writeFileSync(process.argv[2] ?? "../vectors/authorizer.json", JSON.stringify(out, null, 2) + "\n");
console.log(`authorizer.json: ${scenarios.length} Abläufe, ${scenarios.reduce((n, s) => n + s.steps.length, 0)} Schritte, ${facts.length} Facts-Fälle`);
