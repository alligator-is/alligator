import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadBiscuit } from "./biscuit.ts";
import { fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity } from "./identity.ts";
import {
	attenuateToken,
	createRoot,
	decryptRootFile,
	encryptRootFile,
	grantCode,
	inspectToken,
	issueToken,
	parseRootIdText,
	parseTokenText,
	restrictionCode,
	rootIdText,
	signRevocation,
	tokenExpiry,
	tokenText,
	verifyRevocation,
	verifySeal,
} from "./roots.ts";

const seed = new Uint8Array(32).fill(7);
const holder = createIdentity(new Uint8Array(32).fill(1), "classic").peerId;
const other = createIdentity(new Uint8Array(32).fill(2), "classic").peerId;
const expires = new Date("2027-03-01T00:00:00Z");
const fastKdf = { mKiB: 64, t: 1, p: 1 };
/** Limits as in SPEC 9.2, only with more time: the first call of biscuit-wasm takes up to ~20 ms. */
const TEST_LIMITS = { max_facts: 1000, max_iterations: 100, max_time_micro: 1_000_000 };

/** Checks a call as in SPEC 8.5 with biscuit-wasm (the policies as in the authorizer). */
async function allowed(token: Uint8Array, rootEd: Uint8Array, peer: Uint8Array, method: string, time = "2027-01-01T00:00:00Z"): Promise<boolean> {
	const b = await loadBiscuit();
	const t = b.Biscuit.fromBytes(token, b.PublicKey.fromBytes(rootEd, b.SignatureAlgorithm.Ed25519));
	const ab = new b.AuthorizerBuilder();
	ab.setLimits(TEST_LIMITS);
	ab.addCode(`peer(hex:${toHex(peer)}); method("${method}"); time(${time});
group_right("admins", "status");
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
deny if true;`);
	try {
		ab.buildAuthenticated(t).authorize();
		return true;
	} catch {
		return false;
	}
}

test("root ID in both profiles, text form round trip", () => {
	const c = createRoot(seed, "classic");
	const q = createRoot(seed, "pq");
	assert.equal(c.rootId.length, 34);
	assert.equal(q.rootId.length, 68);
	assert.deepEqual(q.rootId.subarray(0, 4), Uint8Array.of(0x82, 0x80, 0xc0, 0x01));
	assert.deepEqual(q.rootId.subarray(4, 36), c.ed25519Public);
	for (const r of [c, q]) assert.deepEqual(parseRootIdText(rootIdText(r.rootId)), r.rootId);
	assert.throws(() => parseRootIdText("bxyz"), (e) => isAlligatorError(e));
	assert.deepEqual(createRoot(seed, "pq").mldsa!.publicKey, q.mldsa!.publicKey, "ML-DSA deterministic from the seed");
});

test("issue, check, restrict a token (classic)", async () => {
	const root = createRoot(seed, "classic");
	const t = await issueToken(root, { holder, rights: ["echo"], prefixes: ["kontakte."], groups: ["admins"], expires });
	assert.equal(t.seal, undefined);
	assert.ok(t.token.length > 250 && t.token.length < 400, `${t.token.length} bytes`);
	const ed = root.ed25519Public;
	assert.equal(await allowed(t.token, ed, holder, "echo"), true);
	assert.equal(await allowed(t.token, ed, holder, "kontakte.list"), true);
	assert.equal(await allowed(t.token, ed, holder, "status"), true, "via the group");
	assert.equal(await allowed(t.token, ed, holder, "foreign"), false);
	assert.equal(await allowed(t.token, ed, other, "echo"), false, "other peer");
	assert.equal(await allowed(t.token, ed, holder, "echo", "2027-03-02T00:00:00Z"), false, "expired");

	const a = await attenuateToken(t.token, root.rootId, { only: ["kontakte."], expires: new Date("2027-02-01T00:00:00Z") });
	assert.equal(await allowed(a, ed, holder, "kontakte.list"), true);
	assert.equal(await allowed(a, ed, holder, "echo"), false);
	assert.equal(await allowed(a, ed, holder, "kontakte.list", "2027-02-02T00:00:00Z"), false, "shorter expiry");

	const info = await inspectToken(a, root.rootId);
	assert.deepEqual(info.blocks.map((b) => b.version), [3, 3]);
	assert.equal(info.blocks[0]!.revocationId.length, 64);
	assert.match(info.blocks[0]!.code, /right_prefix\("kontakte\."\)/);
	assert.deepEqual(tokenExpiry(info), expires);
	await assert.rejects(inspectToken(t.token, createRoot(new Uint8Array(32).fill(9), "classic").rootId), "wrong root");
});

test("profile pq: seal over the revocation ID of the authority block", async () => {
	const root = createRoot(seed, "pq");
	const t = await issueToken(root, { holder, rights: ["echo"], expires });
	assert.equal(t.seal!.length, 3309);
	assert.equal(t.rootPqKey!.length, 1952);
	const rev0 = (await inspectToken(t.token, root.rootId)).blocks[0]!.revocationId;
	assert.equal(verifySeal(root.rootId, t.rootPqKey!, rev0, t.seal!), true);
	assert.equal(verifySeal(root.rootId, t.rootPqKey!, new Uint8Array(64), t.seal!), false, "other token");
	const foreign = createRoot(new Uint8Array(32).fill(9), "pq");
	assert.equal(verifySeal(root.rootId, foreign.mldsa!.publicKey, rev0, t.seal!), false, "key does not match the root ID");
	// signed deterministically, for vectors
	const d1 = await issueToken(root, { holder, rights: ["echo"] }, { deterministic: true });
	const rev = (await inspectToken(d1.token, root.rootId)).blocks[0]!.revocationId;
	assert.equal(verifySeal(root.rootId, d1.rootPqKey!, rev, d1.seal!), true);
});

test("text form of a token (11.2)", async () => {
	for (const profile of ["classic", "pq"] as const) {
		const t = await issueToken(createRoot(seed, profile), { holder, rights: ["echo"], expires });
		const s = tokenText(t);
		assert.match(s, /^alt1[a-z2-7]+$/);
		assert.deepEqual(parseTokenText(s.toUpperCase()), t);
		if (profile === "pq") {
			assert.ok(s.length > 8500 && s.length < 9500, `${s.length} characters`);
			const short = tokenText(t, { withKey: false });
			assert.ok(short.length > 5000 && short.length < 5800, `without key ${short.length} characters`);
			assert.deepEqual(parseTokenText(short), { token: t.token, seal: t.seal });
		} else assert.ok(s.length < 700, `${s.length} characters`);
	}
	assert.throws(() => parseTokenText("alt1zzzz"), (e) => isAlligatorError(e, "token-text"));
});

test("names without quotes; empty tokens rejected", () => {
	assert.throws(() => grantCode({ holder, rights: ['a"); right_prefix("'] }), (e) => isAlligatorError(e, "token-name"));
	assert.throws(() => grantCode({ holder, rights: ["a\\b"] }), (e) => isAlligatorError(e, "token-name"));
	assert.throws(() => grantCode({ holder }), (e) => isAlligatorError(e, "token-empty"));
	assert.equal(restrictionCode({ only: ["echo", "kontakte."] }), 'check if method("echo") or method($m), $m.starts_with("kontakte.");');
});

test("key file: encrypted, wrong passphrase fails (11.3)", () => {
	for (const profile of ["classic", "pq"] as const) {
		const root = createRoot(seed, profile);
		const file = encryptRootFile(root, "secret", fastKdf);
		assert.ok(!Buffer.from(file).includes(Buffer.from(seed)), "seed not in plaintext");
		const back = decryptRootFile(file, "secret");
		assert.deepEqual(back.rootId, root.rootId);
		assert.equal(back.profile, profile);
		assert.throws(() => decryptRootFile(file, "wrong"), (e) => isAlligatorError(e, "root-passphrase"));
	}
});

test("revocation in both profiles (8.8)", () => {
	const rid = new Uint8Array(64).fill(5);
	for (const profile of ["classic", "pq"] as const) {
		const root = createRoot(seed, profile);
		const e = signRevocation(root, 1, rid, 1_800_000_000);
		const r = verifyRevocation(e, root.rootId, root.mldsa?.publicKey);
		assert.deepEqual(r, { rootId: root.rootId, seq: 1, revocationId: rid, until: 1_800_000_000 });
		const foreign = createRoot(new Uint8Array(32).fill(9), profile);
		assert.throws(() => verifyRevocation(e, foreign.rootId, foreign.mldsa?.publicKey), (x) => isAlligatorError(x, "revocation"));
		const broken = e.slice();
		broken[broken.length - 5]! ^= 1;
		assert.throws(() => verifyRevocation(broken, root.rootId, root.mldsa?.publicKey), (x) => isAlligatorError(x, "revocation"));
		if (profile === "pq") assert.ok(e.length > 3300 && e.length < 3700, `${e.length} bytes`);
	}
});

test("cross-check: vectors/tokens.json with all policies from SPEC 8.5", async () => {
	const v = JSON.parse(readFileSync(new URL("../../spec/vectors/tokens.json", import.meta.url), "utf8"));
	const b = await loadBiscuit();
	const pub = b.PublicKey.fromBytes(fromHex(v.root_public_key), b.SignatureAlgorithm.Ed25519);
	for (const [name, h] of Object.entries(v.tokens as Record<string, string>)) {
		const info = await inspectToken(fromHex(h), fromHex(v.root_id));
		assert.deepEqual(info.blocks.map((x) => toHex(x.revocationId)), v.revocation_ids[name], name);
	}
	for (const c of v.cases) {
		const ab = new b.AuthorizerBuilder();
		ab.setLimits(TEST_LIMITS);
		ab.addCode(`peer(hex:${c.peer}); method(${JSON.stringify(c.method)}); time(${c.time}); ${v.authorizer}
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`);
		let allow = true;
		try {
			ab.buildAuthenticated(b.Biscuit.fromBytes(fromHex(v.tokens[c.token]), pub)).authorize();
		} catch {
			allow = false;
		}
		assert.equal(allow, c.allow, c.name);
	}
	const r = verifyRevocation(fromHex(v.revocation.entry), fromHex(v.root_id));
	assert.equal(toHex(r.revocationId), v.revocation.revocation_id);
});

test("text form of tokens (11.2): vectors/tokens.json token_text", () => {
	const v = JSON.parse(readFileSync(new URL("../../spec/vectors/tokens.json", import.meta.url), "utf8"));
	assert.ok(v.token_text.valid.length > 0);
	for (const x of v.token_text.valid) assert.equal(toHex(parseTokenText(x.text).token), x.token, x.name);
	for (const x of v.token_text.invalid) assert.throws(() => parseTokenText(x.text), x.name);
});
