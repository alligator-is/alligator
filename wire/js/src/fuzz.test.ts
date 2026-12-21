/**
 * Fuzzing der Decoder und des Automaten (Phase 2, Schritt 2.7), ohne zusätzliches Paket:
 * ein kleiner Mutator über die Testvektoren als Startkorpus. Der Zufall ist geseedet,
 * jeder Fund lässt sich mit demselben Seed nachstellen.
 *
 *   FUZZ_ITERS=200000 FUZZ_SEED=7 node --test src/fuzz.test.ts
 *
 * Geprüft wird: nur WireError als Fehler (kein TypeError, RangeError …), und was ein
 * Decoder annimmt, codiert der Encoder wieder zu genau denselben Bytes (SPEC 5.4).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { newCallState, STREAM_WINDOW, stepCall, type CallEvent } from "./callstate.ts";
import { decodeValue, encodeValue } from "./cbor.ts";
import { isWireError } from "./errors.ts";
import { decodeFrames, encodeFrames } from "./frames.ts";
import { decodeHello, encodeHello } from "./hello.ts";
import { parsePeerId, parsePeerIdText, peerIdText } from "./identity.ts";
import { decodeManifest, encodeManifest } from "./manifest.ts";

const ITERS = Number(process.env.FUZZ_ITERS ?? 20_000);
const SEED = Number(process.env.FUZZ_SEED ?? 1);

/** xorshift32, geseedet */
function rng(seed: number): () => number {
	let x = seed >>> 0 || 1;
	return () => {
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		return x;
	};
}

function vectorHex(file: string, field: string, ...lists: string[]): Uint8Array[] {
	const doc = JSON.parse(readFileSync(new URL(`../../vectors/${file}`, import.meta.url), "utf8"));
	return lists.flatMap((l) => (doc[l] as Array<Record<string, unknown>>).map((it) => it[field]).filter((h): h is string => typeof h === "string").map(fromHex));
}

/** Bytes, die in CBOR-Köpfen und Frames oft eine Bedeutung haben */
const INTERESTING = [0x00, 0x01, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1f, 0x40, 0x5f, 0x60, 0x7f, 0x80, 0x9f, 0xa0, 0xbf, 0xc0, 0xf4, 0xf5, 0xf6, 0xf7, 0xf9, 0xfa, 0xfb, 0xff];

/** Wendet 1–4 zufällige Änderungen auf eine Kopie an. */
function mutate(r: () => number, seeds: Uint8Array[], b: Uint8Array): Uint8Array {
	let a = Array.from(b);
	for (let k = 1 + (r() % 4); k > 0; k--) {
		const pos = a.length ? r() % a.length : 0;
		switch (r() % 8) {
			case 0: // Bit kippen
				if (a.length) a[pos]! ^= 1 << (r() % 8);
				break;
			case 1: // interessantes Byte
				if (a.length) a[pos] = INTERESTING[r() % INTERESTING.length]!;
				break;
			case 2: // Byte einfügen
				a.splice(pos, 0, r() & 0xff);
				break;
			case 3: // Bytes löschen
				a.splice(pos, 1 + (r() % 4));
				break;
			case 4: // abschneiden
				a = a.slice(0, pos);
				break;
			case 5: { // Stück aus einem anderen Seed einsetzen
				const o = seeds[r() % seeds.length]!;
				const from = o.length ? r() % o.length : 0;
				a.splice(pos, 0, ...o.subarray(from, from + 1 + (r() % 16)));
				break;
			}
			case 6: // Stück verdoppeln
				a.splice(pos, 0, ...a.slice(pos, pos + 1 + (r() % 8)));
				break;
			default: // zufälliges Byte
				if (a.length) a[pos] = r() & 0xff;
		}
	}
	return Uint8Array.from(a);
}

/**
 * Lässt `check` über Seeds und Mutationen laufen. `check` gibt die neu codierten Bytes
 * zurück (oder undefined, wenn abgelehnt) und wirft nur WireError.
 */
function fuzz(name: string, seeds: Uint8Array[], check: (b: Uint8Array, r: number) => Uint8Array | undefined): void {
	test(`Fuzz ${name} (${ITERS} Eingaben, Seed ${SEED})`, () => {
		const r = rng(SEED);
		let accepted = 0;
		for (let i = 0; i < ITERS + seeds.length; i++) {
			const b = i < seeds.length ? seeds[i]! : mutate(r, seeds, seeds[r() % seeds.length]!);
			const extra = r();
			let re: Uint8Array | undefined;
			try {
				re = check(b, extra);
			} catch (e) {
				if (isWireError(e)) continue;
				assert.fail(`${name}: ${String(e)} bei ${toHex(b)} (extra ${extra})`);
			}
			if (re === undefined) continue;
			accepted++;
			assert.equal(toHex(re), toHex(b), `${name}: angenommen, aber anders codiert`);
		}
		assert.ok(accepted > 0, "nichts angenommen: Startkorpus prüfen");
	});
}

const frameSeeds = vectorHex("frames.json", "hex", "values", "invalid_values", "frames", "invalid_frames");

fuzz("CBOR-Wert", frameSeeds, (b) => encodeValue(decodeValue(b)));
fuzz("Frames", frameSeeds, (b) => encodeFrames(decodeFrames(b)));
// HELLO: Inhalt und Länge von `pad` ignoriert der Empfänger (SPEC 4), angenommene
// Bytes sind darum nicht eindeutig. Geprüft wird, dass das Ergebnis stabil codiert.
fuzz("HELLO", vectorHex("hello.json", "hex", "valid", "invalid"), (b, x) => {
	const initiator = (x & 1) !== 0;
	const profile = x & 2 ? "pq" : "classic";
	const once = encodeHello(decodeHello(b, initiator, profile), initiator);
	const twice = encodeHello(decodeHello(once, initiator, profile), initiator);
	assert.equal(toHex(twice), toHex(once), "HELLO: nicht stabil codiert");
	return b; // angenommen
});
fuzz("Manifest", vectorHex("manifest.json", "hex", "valid", "invalid", "wrong_hash"), (b) => encodeManifest(decodeManifest(b)));
fuzz("Peer-ID", vectorHex("identity.json", "peer_id", "text_valid", "invalid_peer_ids"), (b) => parsePeerIdText(peerIdText(parsePeerId(b))));

const EVENTS = ["send_item", "send_done", "recv_item", "recv_credit", "recv_done", "recv_error", "cancel", "consumed", "conn_lost", "finish", "fail"] as const;

test(`Fuzz Zustandsautomat (${ITERS} Folgen, Seed ${SEED})`, () => {
	const r = rng(SEED);
	for (let i = 0; i < ITERS; i++) {
		const callee = (r() & 1) === 1;
		let s = newCallState(callee, r() % 4, 42);
		let granted = s.in;
		let sendable = s.out;
		let delivered = 0;
		let consumed = 0;
		let sent = 0;
		const trace: string[] = [];
		for (let k = r() % 64; k > 0; k--) {
			const t = EVENTS[r() % EVENTS.length]!;
			const n = r() % 4 === 0 ? Number.MAX_SAFE_INTEGER : r() % 20;
			if (t === "consumed" && consumed >= delivered) continue;
			const ev = { type: t, value: k, n, code: n } as CallEvent;
			trace.push(`${t}:${n}`);
			const before = s;
			const [next, step] = stepCall(s, ev);
			s = next;
			const where = `${callee ? "callee" : "caller"} kind ${s.kind}: ${trace.join(" ")}`;
			if (before.phase === "closed") assert.ok(s.phase === "closed" && step.send.length === 0, `ZU verlassen: ${where}`);
			if (t === "recv_credit" && s.out > before.out) sendable = Math.min(Number.MAX_SAFE_INTEGER, sendable + (s.out - before.out));
			for (const f of step.send) {
				assert.ok(f.type !== "notify" && f.type !== "pad" && f.id === 42, `falsche ID: ${where}`);
				if (f.type === "item") sent++;
				if (f.type === "credit") granted += f.n;
			}
			if (step.app?.type === "item") delivered++;
			if (t === "consumed") consumed++;
			assert.ok(delivered <= granted, `mehr ITEMs angenommen als Credits vergeben: ${where}`);
			assert.ok(sent <= sendable, `mehr ITEMs gesendet als Credits da waren: ${where}`);
			assert.ok(s.in <= STREAM_WINDOW, `Empfangsfenster zu groß: ${where}`);
		}
	}
});

/**
 * Gegenprüfung mit dem Go-Fuzzkorpus (vectors/fuzz-corpus.json, erzeugt mit
 * go/cmd/fuzzcorpus): Jede Eingabe wird in TS gleich angenommen oder abgelehnt, und die
 * neu codierten Bytes stimmen mit Go überein.
 */
test("Fuzzkorpus aus Go: gleiche Entscheidung und gleiche Bytes", () => {
	type Entry = { hex: string; initiator?: boolean; profile?: "classic" | "pq"; ok: boolean; re?: string };
	const doc = JSON.parse(readFileSync(new URL("../../vectors/fuzz-corpus.json", import.meta.url), "utf8")) as Record<string, Entry[]>;
	const run: Record<string, (b: Uint8Array, e: Entry) => Uint8Array> = {
		value: (b) => encodeValue(decodeValue(b)),
		frames: (b) => encodeFrames(decodeFrames(b)),
		manifest: (b) => encodeManifest(decodeManifest(b)),
		hello: (b, e) => encodeHello(decodeHello(b, e.initiator!, e.profile!), e.initiator!),
	};
	let n = 0;
	for (const [target, f] of Object.entries(run)) {
		for (const e of doc[target]!) {
			let re: string | undefined;
			try {
				re = toHex(f(fromHex(e.hex), e));
			} catch (err) {
				if (!isWireError(err)) throw err;
			}
			assert.equal(re !== undefined, e.ok, `${target} ${e.hex}: Go ${e.ok ? "nimmt an" : "lehnt ab"}`);
			if (e.ok) assert.equal(re, e.re, `${target} ${e.hex}: anders codiert als Go`);
			n++;
		}
	}
	assert.ok(n > 100, `nur ${n} Eingaben`);
});

test("riesige Längenangaben werden sofort abgelehnt (Speicher begrenzt)", () => {
	for (const h of ["9b000000ffffffffff00", "5b000000ffffffffff00", "bb000000ffffffffff00", "7b000000ffffffffff00", "9a7fffffff00", "84019a7fffffff", "9f00ff", "5f00ff"]) {
		const t = performance.now();
		assert.throws(() => decodeValue(fromHex(h)), isWireError, h);
		assert.throws(() => decodeFrames(fromHex(h)), isWireError, h);
		assert.ok(performance.now() - t < 100, `${h} zu langsam`);
	}
});
