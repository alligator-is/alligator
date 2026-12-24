/**
 * Generates vectors/tokens.json: tokens as alligator-admin issues them, with expected
 * decisions per SPEC 8.5, revocation IDs and a revocation (8.8, profile classic).
 * Go and Rust use it to check that they read tokens from TypeScript the same way.
 *
 *   node examples/token-vectors.ts ../spec/vectors/tokens.json
 *
 * Biscuit signatures are random; the file is therefore only regenerated when needed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { attenuateToken, createIdentity, createRoot, fromHex, inspectToken, issueToken, parseTokenText, signRevocation, tokenText, toHex } from "../src/main.ts";

/**
 * Text form (11.2) from the tokens of the file: valid texts and aliases, invalid forms
 * (non-zero padding bits, padding, wrong prefix, inner whitespace).
 */
function tokenTextCases(tokens: Record<string, string>) {
	const B32 = "abcdefghijklmnopqrstuvwxyz234567";
	const valid: { name: string; text: string; token: string }[] = [];
	const invalid: { name: string; text: string }[] = [];
	for (const [name, hex] of Object.entries(tokens)) {
		const text = tokenText({ token: fromHex(hex) });
		valid.push({ name, text, token: hex });
		valid.push({ name: `${name} in upper case`, text: text.toUpperCase(), token: hex });
		const body = text.slice(4);
		if (body.length % 8 !== 0) {
			const last = B32.indexOf(body[body.length - 1]!);
			const flipped = text.slice(0, -1) + B32[last ^ 1];
			let ok = true;
			try {
				parseTokenText(flipped);
			} catch {
				ok = false;
			}
			if (ok) throw new Error("non-zero padding bits accepted");
			invalid.push({ name: `${name}: non-zero padding bits`, text: flipped });
		}
		invalid.push({ name: `${name}: with padding`, text: text + "=".repeat((8 - (body.length % 8)) % 8 || 8) });
		invalid.push({ name: `${name}: prefix of a ticket`, text: "alg1" + body });
		invalid.push({ name: `${name}: inner space`, text: text.slice(0, 30) + " " + text.slice(30) });
	}
	return { valid, invalid };
}

// Only add the text form to an existing file (Biscuit signatures are random):
//   node examples/token-vectors.ts ../spec/vectors/tokens.json --text-only
if (process.argv[3] === "--text-only") {
	const path = process.argv[2]!;
	const old = JSON.parse(readFileSync(path, "utf8"));
	old.token_text = tokenTextCases(old.tokens);
	writeFileSync(path, JSON.stringify(old, null, 2) + "\n");
	console.log(`tokens.json: text form added (${old.token_text.valid.length} valid, ${old.token_text.invalid.length} invalid)`);
	process.exit(0);
}

const root = createRoot(new Uint8Array(32).fill(7), "classic");
const holder = createIdentity(new Uint8Array(32).fill(1), "classic").peerId;
const other = createIdentity(new Uint8Array(32).fill(2), "classic").peerId;

const base = await issueToken(root, { holder, rights: ["echo"], prefixes: ["contacts."], groups: ["admins"], expires: new Date("2027-03-01T00:00:00Z") });
const att = await attenuateToken(base.token, root.rootId, { only: ["contacts.", "status"], expires: new Date("2027-02-01T00:00:00Z") });
const tokens = { basis: base.token, attenuated: att };

const ids = Object.fromEntries(
	await Promise.all(Object.entries(tokens).map(async ([k, t]) => [k, (await inspectToken(t, root.rootId)).blocks.map((b) => toHex(b.revocationId))])),
);

const T1 = "2027-01-01T00:00:00Z";
const cases: Array<[keyof typeof tokens, Uint8Array, string, string, boolean, string]> = [
	["basis", holder, "echo", T1, true, "right"],
	["basis", holder, "contacts.list", T1, true, "right_prefix"],
	["basis", holder, "status", T1, true, "group_right"],
	["basis", holder, "admin.users", T1, true, "group_prefix"],
	["basis", holder, "foreign", T1, false, "no right"],
	["basis", other, "echo", T1, false, "other peer"],
	["basis", holder, "echo", "2027-03-01T00:00:00Z", false, "expired (boundary)"],
	["basis", holder, "echo", "2027-02-28T23:59:59Z", true, "just before expiry"],
	["attenuated", holder, "contacts.list", T1, true, "prefix allowed"],
	["attenuated", holder, "status", T1, true, "method allowed"],
	["attenuated", holder, "echo", T1, false, "attenuated"],
	["attenuated", holder, "contacts.list", "2027-02-02T00:00:00Z", false, "shorter expiry"],
	["attenuated", other, "contacts.list", T1, false, "other peer"],
];

const revocation = signRevocation(root, 1, fromHex(ids.basis![0]!), 1_803_859_200);

const out = {
	comment: [
		"Tokens from alligator-admin (TypeScript, biscuit-wasm), root seed 32 × 0x07, profile classic.",
		"authorizer: facts of the service in addition to peer, method, time and the policies from SPEC 8.5.",
		"cases: token, peer (hex), method, time (RFC 3339), allow.",
		"revocation: COSE_Sign1 per SPEC 8.8 over the revocation ID of block 0 of the token basis.",
		"token_text: text form per 11.2; valid yields token, invalid MUST be rejected.",
		"Generated with node examples/token-vectors.ts; Biscuit signatures are random.",
	],
	root_public_key: toHex(root.ed25519Public),
	root_id: toHex(root.rootId),
	authorizer: 'group_right("admins", "status"); group_prefix("admins", "admin.");',
	tokens: Object.fromEntries(Object.entries(tokens).map(([k, t]) => [k, toHex(t)])),
	revocation_ids: ids,
	cases: cases.map(([token, peer, method, time, allow, name]) => ({ name, token, peer: toHex(peer), method, time, allow })),
	revocation: { entry: toHex(revocation), seq: 1, revocation_id: ids.basis![0], until: 1_803_859_200 },
	token_text: tokenTextCases(Object.fromEntries(Object.entries(tokens).map(([k, t]) => [k, toHex(t)]))),
};
writeFileSync(process.argv[2] ?? "../spec/vectors/tokens.json", JSON.stringify(out, null, 2) + "\n");
console.log(`tokens.json: ${Object.keys(tokens).length} tokens, ${cases.length} cases`);
