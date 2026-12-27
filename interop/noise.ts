/**
 * The own Noise code (js/src/noise.ts) against two libraries others maintain: flynn/noise (Go) and snow
 * (Rust), with random input (PLANUNG ZN). Fixed vectors only show the cases somebody thought of.
 *
 *   node interop/noise.ts [--cases 1000] [--seed <hex>] [--no-build]
 *
 * Each case has random keys, prologue and payloads, and after the handshake some messages in both
 * directions. With the same one-time keys every byte must be the same: both messages of the handshake, its
 * hash, the messages after it. Then each side reads a message that was changed on the way (a bit, the
 * length, a key of small order): all three must refuse it, and accept the unchanged one. They must also
 * refuse a message that is right but for a DH of zeros (SPEC 4). In addition the search for the fitting
 * `appKey` (SPEC 2.6), which is own code in all three languages.
 *
 * The seed stands in the output: with it the same cases come again.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { x25519 } from "../js/node_modules/@noble/curves/ed25519.js";
import { blake2s } from "../js/node_modules/@noble/hashes/blake2.js";
import { createIdentity, noiseHkdf } from "../js/src/identity.ts";
import { createCipherState, createHandshakeRaw, createInitiator, decryptWithAd, encryptWithAd, NOISE_PROTOCOL, readFirstMessage, readHandshake, writeHandshake, type HandshakeState, type Transport } from "../js/src/noise.ts";
import { sh } from "./docker-drivers.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const option = (name: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i < 0 ? undefined : process.argv[i + 1];
};
const CASES = Number(option("cases") ?? 1000);
const SEED = option("seed") ?? randomBytes(16).toString("hex");

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const EMPTY = new Uint8Array(0);

/** Random bytes that come again with the same seed. */
function source(seed: string) {
	let n = 0;
	const bytes = (len: number): Uint8Array => {
		const out = Buffer.alloc(len);
		for (let at = 0; at < len; at += 64) createHash("sha512").update(`${seed}/${n++}`).digest().copy(out, at);
		return new Uint8Array(out);
	};
	const below = (max: number) => Number(Buffer.from(bytes(6)).readUIntBE(0, 6) % max);
	return { bytes, below, pick: <T>(list: readonly T[]): T => list[below(list.length)]! };
}
type Source = ReturnType<typeof source>;

/** Lengths around the limits of the blocks of BLAKE2s, ChaCha20 and Poly1305, else any; now and then a large one. */
function length(r: Source, max: number): number {
	const kind = r.below(20);
	const len = kind < 8 ? r.pick([0, 1, 15, 16, 17, 31, 32, 33, 63, 64, 65, 127, 128, 129]) : kind < 19 ? r.below(600) : r.below(max + 1);
	return Math.min(len, max);
}

type Case = { prologue: Uint8Array; si: Uint8Array; ei: Uint8Array; sr: Uint8Array; er: Uint8Array; p1: Uint8Array; p2: Uint8Array; data: Uint8Array[] };
type Answer = { ok: boolean; p?: string; m1?: string; m2?: string; h?: string; data?: string[] | null; appKey?: string };
type Library = { name: string; ask: (t: Record<string, unknown>) => Promise<Answer>; end: () => void };

const start = (c: Case, initiator: boolean): HandshakeState =>
	createHandshakeRaw({
		initiator,
		prologue: c.prologue,
		staticSecret: initiator ? c.si : c.sr,
		remoteStatic: initiator ? createHandshakeRaw({ initiator: false, prologue: EMPTY, staticSecret: c.sr }).s.publicKey : undefined,
		ephemeral: initiator ? c.ei : c.er,
	});

/** The points of small order and their other spellings: a DH with them is all zero (RFC 7748, 6.1). */
const SMALL_ORDER = [
	"0000000000000000000000000000000000000000000000000000000000000000",
	"0100000000000000000000000000000000000000000000000000000000000000",
	"e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
	"5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
].map((h) => new Uint8Array(Buffer.from(h, "hex")));

/** A sender that computes with a DH of zeros where its own key `point` is of small order; it knows that result without any secret. */
function crafted(c: Case, where: "" | "e1" | "s1" | "e2", point: Uint8Array): { m1: Uint8Array; m2: Uint8Array } {
	const pub = (secret: Uint8Array) => x25519.getPublicKey(secret);
	const dh = (secret: Uint8Array, key: Uint8Array) => (key === point ? new Uint8Array(32) : x25519.getSharedSecret(secret, key));
	const joined = (...list: Uint8Array[]) => new Uint8Array(Buffer.concat(list));
	let h = blake2s(new TextEncoder().encode(NOISE_PROTOCOL)); // longer than 32 bytes
	let ck = h;
	let k = EMPTY;
	const mix = (b: Uint8Array) => void (h = blake2s(joined(h, b)));
	const key = (ikm: Uint8Array) => void ([ck, k] = noiseHkdf(ck, ikm, 2) as [Uint8Array, Uint8Array]);
	const seal = (p: Uint8Array) => {
		const out = encryptWithAd(createCipherState(k), h, p); // each key seals once here
		mix(out);
		return out;
	};
	const rs = pub(c.sr);
	const e1 = where === "e1" ? point : pub(c.ei);
	const s1 = where === "s1" ? point : pub(c.si);
	[c.prologue, rs, e1].forEach(mix);
	key(dh(c.sr, e1));
	const s = seal(s1);
	key(dh(c.sr, s1));
	const m1 = joined(e1, s, seal(c.p1));
	const e2 = where === "e2" ? point : pub(c.er);
	mix(e2);
	key(dh(c.ei, e2));
	key(dh(c.si, e2));
	return { m1, m2: joined(e2, seal(c.p2)) };
}

/** A message as it could arrive after somebody changed it, and what was done. */
function damaged(r: Source, m: Uint8Array): [string, Uint8Array] {
	const b = m.slice();
	switch (r.below(6)) {
		case 0:
			return ["shorter", b.subarray(0, r.below(b.length))];
		case 1:
			return ["longer", new Uint8Array([...b, ...r.bytes(1 + r.below(20))])];
		case 2:
			b.set(r.pick(SMALL_ORDER), 0);
			return ["key of small order", b];
		case 3:
			b[31]! ^= 0x80; // X25519 ignores this bit, the hash must not
			return ["highest bit of the key", b];
		default: {
			const bit = r.below(b.length * 8);
			b[bit >> 3]! ^= 1 << (bit & 7);
			return [`bit ${bit}`, b];
		}
	}
}

function library(name: string, program: string): Library {
	const child = spawn(program, [], { stdio: ["pipe", "pipe", "inherit"] });
	const waiting: ((a: Answer) => void)[] = [];
	createInterface({ input: child.stdout }).on("line", (l) => waiting.shift()!(JSON.parse(l) as Answer));
	child.once("exit", (code) => {
		if (waiting.length) throw new Error(`${name} ended with ${code}`);
	});
	return {
		name,
		ask: (t) => new Promise((done) => {
			waiting.push(done);
			child.stdin.write(`${JSON.stringify(t, (_, v: unknown) => (v instanceof Uint8Array ? hex(v) : v))}\n`);
		}),
		end: () => child.stdin.end(),
	};
}

/** The own code reads; `undefined`: refused. */
function own<T>(f: () => T): T | undefined {
	try {
		return f();
	} catch {
		return undefined;
	}
}

const failed: string[] = [];
let compared = 0;
function same(where: string, own: unknown, theirs: unknown): void {
	compared++;
	if (JSON.stringify(own) !== JSON.stringify(theirs)) failed.push(`${where}: own ${JSON.stringify(own)?.slice(0, 120)}, library ${JSON.stringify(theirs)?.slice(0, 120)}`);
}

async function check(r: Source, n: number, libs: Library[]): Promise<void> {
	const c: Case = {
		prologue: r.bytes(length(r, 1000)),
		...{ si: r.bytes(32), ei: r.bytes(32), sr: r.bytes(32), er: r.bytes(32) },
		p1: r.bytes(length(r, 65535 - 96)),
		p2: r.bytes(length(r, 65535 - 48)),
		// one case with so many messages that the nonce needs a second byte
		data: Array.from({ length: n === 0 ? 600 : r.below(6) }, () => r.bytes(n === 0 ? r.below(20) : length(r, 65535 - 16))),
	};
	const [i, a] = [start(c, true), start(c, false)];
	const m1 = writeHandshake(i, c.p1).message;
	const got1 = readHandshake(a, m1).payload;
	const two = writeHandshake(a, c.p2);
	const got2 = readHandshake(i, two.message);
	const [ti, tr] = [got2.transport!, two.transport!];
	const data = c.data.map((p, k) => {
		const [from, to]: [Transport, Transport] = k % 2 === 0 ? [ti, tr] : [tr, ti];
		const sent = encryptWithAd(from.send, EMPTY, p);
		if (hex(decryptWithAd(to.recv, EMPTY, sent)) !== hex(p)) failed.push(`case ${n}: own message ${k} does not come back`);
		return hex(sent);
	});
	if (hex(got1) !== hex(c.p1) || hex(got2.payload) !== hex(c.p2) || hex(ti.handshakeHash) !== hex(tr.handshakeHash)) failed.push(`case ${n}: own handshake does not fit itself`);

	const [how1, bad1] = damaged(r, m1);
	const [how2, bad2] = damaged(r, two.message);
	const read1 = (m: Uint8Array) => own(() => {
		const hs = start(c, false);
		const p = readHandshake(hs, m).payload;
		const w = writeHandshake(hs, c.p2);
		return { p: hex(p), m2: hex(w.message), h: hex(w.transport!.handshakeHash) };
	});
	const read2 = (m: Uint8Array) => own(() => {
		const hs = start(c, true);
		writeHandshake(hs, c.p1);
		const x = readHandshake(hs, m);
		return { p: hex(x.payload), h: hex(x.transport!.handshakeHash) };
	});
	if (read1(bad1)) failed.push(`case ${n}: message 1 (${how1}) accepted by the own code`);
	if (read2(bad2)) failed.push(`case ${n}: message 2 (${how2}) accepted by the own code`);

	// all three refuse a DH of zeros, also when everything else in the message is right
	const point = r.pick(SMALL_ORDER);
	const zeros = n % 5 ? [] : [crafted(c, "e1", point).m1, crafted(c, "s1", point).m1, crafted(c, "e2", point).m2]; // slow
	if (zeros.length) {
		const right = crafted(c, "", point);
		if (hex(right.m1) !== hex(m1) || hex(right.m2) !== hex(two.message)) failed.push(`case ${n}: the crafted messages are wrong`);
	}
	if (zeros.some((m, k) => (k < 2 ? read1 : read2)(m))) failed.push(`case ${n}: a DH of zeros accepted by the own code, ${hex(point)}`);

	// which appKey fits, among up to four; sometimes none
	const seed = r.bytes(32);
	const appKeys = Array.from({ length: 1 + r.below(4) }, () => hex(r.bytes(r.below(20))));
	const used = r.below(5) === 0 ? "another one" : r.pick(appKeys);
	const init = createInitiator({ profile: "classic", appKey: used, seed: r.bytes(32), remote: createIdentity(seed, "classic").peerId });
	const first = writeHandshake(init, c.p1.subarray(0, 100)).message;
	const m = r.below(4) === 0 ? damaged(r, first)[1] : first;
	const ownFirst = own(() => {
		const x = readFirstMessage({ profile: "classic", appKey: "", seed }, appKeys, m);
		return { p: hex(x.payload), appKey: x.appKey };
	});
	if (m === first && !!ownFirst !== appKeys.includes(used)) failed.push(`case ${n}: appKey ${ownFirst ? "found" : "not found"}`);

	await Promise.all(libs.map(async (l) => {
		const at = (what: string) => `case ${n}, ${l.name}, ${what}`;
		const [whole, r1, r2, b1, b2, f, ...z] = await Promise.all([
			l.ask({ op: "whole", ...c }),
			l.ask({ op: "read1", ...c, data: [], m1 }),
			l.ask({ op: "read2", ...c, data: [], m2: two.message }),
			l.ask({ op: "read1", ...c, data: [], m1: bad1 }),
			l.ask({ op: "read2", ...c, data: [], m2: bad2 }),
			l.ask({ op: "first", seed, appKeys, m1: m }),
			...zeros.map((m, k) => l.ask(k < 2 ? { op: "read1", ...c, data: [], m1: m } : { op: "read2", ...c, data: [], m2: m })),
		]);
		same(at("message 1"), hex(m1), whole.m1);
		same(at("message 2"), hex(two.message), whole.m2);
		same(at("hash"), hex(ti.handshakeHash), whole.h);
		same(at("messages after it"), data, whole.data ?? []);
		same(at("reads message 1"), read1(m1), r1.ok ? { p: r1.p, m2: r1.m2, h: r1.h } : undefined);
		same(at("reads message 2"), read2(two.message), r2.ok ? { p: r2.p, h: r2.h } : undefined);
		same(at(`message 1 with: ${how1}`), false, b1.ok);
		same(at(`message 2 with: ${how2}`), false, b2.ok);
		z.forEach((x, k) => same(at(`DH of zeros ${k}, ${hex(point)}`), false, x.ok));
		same(at("appKey"), ownFirst, f.ok ? { p: f.p, appKey: f.appKey } : undefined);
	}));
}

const tmp = mkdtempSync(join(tmpdir(), "alg-noise-"));
const go = join(tmp, `noisecheck${exe}`);
try {
	await Promise.all([
		sh("go", ["build", "-o", go, "./cmd/noisecheck"], { cwd: `${root}go` }),
		process.argv.includes("--no-build") ? undefined : sh("cargo", ["build", "--quiet", "-p", "alligator-is", "--bin", "noisecheck"], { cwd: root }),
	]);
	const libs = [library("flynn/noise", go), library("snow", join(root, "target", "debug", `noisecheck${exe}`))];
	const r = source(SEED);
	const t0 = Date.now();
	// some at once: the libraries answer in the order of the questions
	for (let n = 0; n < CASES && failed.length < 20; n++) await check(r, n, libs);
	libs.forEach((l) => l.end());
	console.log(`noise ${failed.length ? "FAILED" : "ok"}   ${CASES} cases, ${compared} comparisons with flynn/noise and snow, in ${Math.round((Date.now() - t0) / 1000)} s, --seed ${SEED}`);
	for (const f of failed) console.log(`  ${f}`);
	if (failed.length) process.exitCode = 1;
} finally {
	await new Promise((x) => setTimeout(x, 200)); // Windows: the programs have ended before their file goes
	rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
