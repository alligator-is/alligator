/**
 * Erzeugt vectors/tokens.json: Tokens, wie alligator-admin sie ausstellt, mit erwarteten
 * Entscheidungen nach SPEC 8.5, Revocation-IDs und einem Widerruf (8.8, Profil classic).
 * Go und Rust prüfen damit, dass sie Tokens aus TypeScript gleich lesen.
 *
 *   node examples/token-vectors.ts ../vectors/tokens.json
 *
 * Biscuit-Signaturen sind zufällig; die Datei wird darum nur bei Bedarf neu erzeugt.
 */
import { writeFileSync } from "node:fs";
import { attenuateToken, createIdentity, createRoot, fromHex, inspectToken, issueToken, signRevocation, toHex } from "../src/main.ts";

const root = createRoot(new Uint8Array(32).fill(7), "classic");
const holder = createIdentity(new Uint8Array(32).fill(1), "classic").peerId;
const other = createIdentity(new Uint8Array(32).fill(2), "classic").peerId;

const base = await issueToken(root, { holder, rights: ["echo"], prefixes: ["kontakte."], groups: ["admins"], expires: new Date("2027-03-01T00:00:00Z") });
const att = await attenuateToken(base.token, root.rootId, { only: ["kontakte.", "status"], expires: new Date("2027-02-01T00:00:00Z") });
const tokens = { basis: base.token, eingeschraenkt: att };

const ids = Object.fromEntries(
	await Promise.all(Object.entries(tokens).map(async ([k, t]) => [k, (await inspectToken(t, root.rootId)).blocks.map((b) => toHex(b.revocationId))])),
);

const T1 = "2027-01-01T00:00:00Z";
const cases: Array<[keyof typeof tokens, Uint8Array, string, string, boolean, string]> = [
	["basis", holder, "echo", T1, true, "right"],
	["basis", holder, "kontakte.list", T1, true, "right_prefix"],
	["basis", holder, "status", T1, true, "group_right"],
	["basis", holder, "admin.users", T1, true, "group_prefix"],
	["basis", holder, "fremd", T1, false, "kein Recht"],
	["basis", other, "echo", T1, false, "anderer Peer"],
	["basis", holder, "echo", "2027-03-01T00:00:00Z", false, "abgelaufen (Grenze)"],
	["basis", holder, "echo", "2027-02-28T23:59:59Z", true, "kurz vor Ablauf"],
	["eingeschraenkt", holder, "kontakte.list", T1, true, "Präfix erlaubt"],
	["eingeschraenkt", holder, "status", T1, true, "Methode erlaubt"],
	["eingeschraenkt", holder, "echo", T1, false, "eingeschränkt"],
	["eingeschraenkt", holder, "kontakte.list", "2027-02-02T00:00:00Z", false, "kürzerer Ablauf"],
	["eingeschraenkt", other, "kontakte.list", T1, false, "anderer Peer"],
];

const revocation = signRevocation(root, 1, fromHex(ids.basis![0]!), 1_803_859_200);

const out = {
	comment: [
		"Tokens aus alligator-admin (TypeScript, biscuit-wasm), Root-Seed 32 × 0x07, Profil classic.",
		"authorizer: Facts des Dienstes zusätzlich zu peer, method, time und den Policies aus SPEC 8.5.",
		"cases: token, peer (hex), method, time (RFC 3339), allow.",
		"revocation: COSE_Sign1 nach SPEC 8.8 über die Revocation-ID von Block 0 des Tokens basis.",
		"Erzeugt mit node examples/token-vectors.ts; Biscuit-Signaturen sind zufällig.",
	],
	root_public_key: toHex(root.ed25519Public),
	root_id: toHex(root.rootId),
	authorizer: 'group_right("admins", "status"); group_prefix("admins", "admin.");',
	tokens: Object.fromEntries(Object.entries(tokens).map(([k, t]) => [k, toHex(t)])),
	revocation_ids: ids,
	cases: cases.map(([token, peer, method, time, allow, name]) => ({ name, token, peer: toHex(peer), method, time, allow })),
	revocation: { entry: toHex(revocation), seq: 1, revocation_id: ids.basis![0], bis: 1_803_859_200 },
};
writeFileSync(process.argv[2] ?? "../vectors/tokens.json", JSON.stringify(out, null, 2) + "\n");
console.log(`tokens.json: ${Object.keys(tokens).length} Tokens, ${cases.length} Fälle`);
