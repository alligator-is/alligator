/**
 * Biscuit (SPEC 8): Vorprüfung eines Tokens ohne Bibliothek (8.2) und Laden von
 * `biscuit-wasm` ohne Flag und ohne Warnung (A.5). Nur Daten und Funktionen.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { wireError } from "./errors.ts";

/** Grenzen der Vorprüfung (SPEC 9.2). */
export type TokenLimits = { maxSize: number; maxBlocks: number };
export const DEFAULT_TOKEN_LIMITS: TokenLimits = { maxSize: 4096, maxBlocks: 8 };

/** Einzige erlaubte Blockversion (Datalog v3.0, SPEC 8.2). */
export const BLOCK_VERSION = 3;

type Field = { no: number; wire: number; varint?: number; bytes?: Uint8Array };

/** Liest die Felder einer Protobuf-Nachricht; wirft bei kaputten Daten `token-format`. */
function protoFields(buf: Uint8Array): Field[] {
	const bad = () => wireError("token-format", "Token ist kein gültiges Protobuf");
	const out: Field[] = [];
	let i = 0;
	const varint = (): number => {
		let v = 0;
		for (let shift = 0; ; shift += 7) {
			// int64 kommt mit bis zu 10 Byte; große Werte sind hier nur ungefähr (reicht zum Prüfen).
			if (i >= buf.length || shift > 63) throw bad();
			const b = buf[i++]!;
			v += (b & 0x7f) * 2 ** shift;
			if (b < 0x80) return v;
		}
	};
	while (i < buf.length) {
		const key = varint();
		const no = Math.floor(key / 8);
		const wire = key % 8;
		if (no === 0) throw bad();
		if (wire === 0) out.push({ no, wire, varint: varint() });
		else if (wire === 2) {
			const n = varint();
			if (n > buf.length - i) throw bad();
			out.push({ no, wire, bytes: buf.subarray(i, i + n) });
			i += n;
		} else if (wire === 1 || wire === 5) {
			const n = wire === 1 ? 8 : 4;
			if (n > buf.length - i) throw bad();
			out.push({ no, wire });
			i += n;
		} else throw bad();
	}
	return out;
}

/**
 * Erlaubte Felder je Protobuf-Nachricht: Datalog v3.0, wie im Schema von biscuit-go v2.2.3.
 * Eintrag: [Wire-Typ, Unternachricht oder größter Enum-Wert].
 */
type Rule = [wire: number, sub?: string | number];
const V30: Record<string, Record<number, Rule>> = {
	Biscuit: { 1: [0], 2: [2, "SignedBlock"], 3: [2, "SignedBlock"], 4: [2] },
	SignedBlock: { 1: [2, "Block"], 2: [2, "PublicKey"], 3: [2] },
	PublicKey: { 1: [0, 0], 2: [2] },
	Block: { 1: [2], 2: [2], 3: [0], 4: [2, "Fact"], 5: [2, "Rule"], 6: [2, "Check"] },
	Fact: { 1: [2, "Predicate"] },
	Rule: { 1: [2, "Predicate"], 2: [2, "Predicate"], 3: [2, "Expression"] },
	Check: { 1: [2, "Rule"] },
	Predicate: { 1: [0], 2: [2, "Term"] },
	Term: { 1: [0], 2: [0], 3: [0], 4: [0], 5: [2], 6: [0], 7: [2, "Set"] },
	Set: { 1: [2, "SetTerm"] },
	SetTerm: { 1: [0], 2: [0], 3: [0], 4: [0], 5: [2], 6: [0] },
	Expression: { 1: [2, "Op"] },
	Op: { 1: [2, "Term"], 2: [2, "Unary"], 3: [2, "Binary"] },
	Unary: { 1: [0, 2] },
	Binary: { 1: [0, 16] },
};
const ONE_OF = new Set(["Term", "SetTerm", "Op"]);

function checkV30(buf: Uint8Array, type: string): void {
	const rules = V30[type]!;
	const fields = protoFields(buf);
	if (ONE_OF.has(type) && fields.length !== 1) throw wireError("token-format", `${type} braucht genau einen Inhalt`);
	if (type === "Set") {
		// Wie biscuit-go: nicht leer, alle Elemente vom gleichen Typ.
		const kinds = new Set(fields.map((f) => protoFields(f.bytes ?? new Uint8Array()).map((x) => x.no).join()));
		if (fields.length === 0 || kinds.size !== 1) throw wireError("token-version", "Menge leer oder mit gemischten Typen");
	}
	for (const f of fields) {
		const rule = rules[f.no];
		if (!rule) throw wireError("token-version", `${type}: Feld ${f.no} gehört nicht zu Datalog v3.0`);
		if (rule[0] !== f.wire) throw wireError("token-format", `${type}: Feld ${f.no} mit falschem Typ`);
		const sub = rule[1];
		if (typeof sub === "number" && f.varint! > sub) throw wireError("token-version", `${type}: Wert ${f.varint} gehört nicht zu Datalog v3.0`);
		if (typeof sub === "string") checkV30(f.bytes!, sub);
	}
}

/**
 * Vorprüfung nach SPEC 8.2, bevor die Biscuit-Bibliothek das Token sieht: Größe, Zahl
 * der Blöcke und Version jedes Blocks. Gibt die Versionen zurück (Authority zuerst) oder
 * wirft `token-size`, `token-blocks`, `token-version` bzw. `token-format`. Signaturen
 * prüft sie nicht.
 */
export function tokenPrecheck(token: Uint8Array, limits: TokenLimits = DEFAULT_TOKEN_LIMITS): number[] {
	if (token.length > limits.maxSize) throw wireError("token-size", `Token hat ${token.length} Byte, erlaubt sind ${limits.maxSize}`);
	const top = protoFields(token);
	const signed = top.filter((f) => f.no === 2 || f.no === 3);
	const authority = top.filter((f) => f.no === 2);
	if (authority.length !== 1 || signed.some((f) => !f.bytes)) throw wireError("token-format", "Token braucht genau einen Authority-Block");
	if (signed.length > limits.maxBlocks) throw wireError("token-blocks", `Token hat ${signed.length} Blöcke, erlaubt sind ${limits.maxBlocks}`);
	const ordered = [authority[0]!, ...top.filter((f) => f.no === 3)];
	const versions = ordered.map((s) => {
		const block = protoFields(s.bytes!).find((f) => f.no === 1)?.bytes;
		if (!block) throw wireError("token-format", "SignedBlock ohne Block");
		const version = protoFields(block).find((f) => f.no === 3)?.varint ?? 0;
		if (version !== BLOCK_VERSION) throw wireError("token-version", `Block mit Version ${version}, erlaubt ist nur ${BLOCK_VERSION}`);
		return version;
	});
	// Die Version allein reicht nicht: biscuit-auth schreibt z. B. Arrays ([…], Datalog 3.3)
	// in Blöcke mit Version 3. Darum werden alle Felder gegen v3.0 geprüft.
	checkV30(token, "Biscuit");
	return versions;
}

/**
 * Symbole aller Blöcke (Feld `symbols` im Block-Protobuf), z. B. um zu sehen, ob ein
 * Token das Prädikat `arg` verwendet (SPEC 8.5, Cache). Erwartet ein vorgeprüftes Token.
 */
export function tokenSymbols(token: Uint8Array): string[] {
	const dec = new TextDecoder("utf-8", { fatal: true });
	const out: string[] = [];
	for (const s of protoFields(token).filter((f) => f.no === 2 || f.no === 3)) {
		const block = protoFields(s.bytes!).find((f) => f.no === 1)?.bytes;
		if (!block) throw wireError("token-format", "SignedBlock ohne Block");
		for (const f of protoFields(block)) {
			if (f.no !== 1) continue;
			if (!f.bytes) throw wireError("token-format", "Symbol ist kein String");
			try {
				out.push(dec.decode(f.bytes));
			} catch {
				throw wireError("token-format", "Symbol ist kein UTF-8");
			}
		}
	}
	return out;
}

/** Erstes Symbol eines Blocks; 0–27 sind die festen Symbole von Biscuit. */
const SYMBOL_OFFSET = 1024;

/**
 * Peer-IDs aus den Facts `holder(hex:…)` des Authority-Blocks (SPEC 8.3, 8.10), direkt aus
 * dem Protobuf. Erwartet ein vorgeprüftes Token.
 */
export function tokenHolders(token: Uint8Array): Uint8Array[] {
	const authority = protoFields(token).find((f) => f.no === 2)?.bytes;
	const block = authority && protoFields(authority).find((f) => f.no === 1)?.bytes;
	if (!block) throw wireError("token-format", "Token ohne Authority-Block");
	const fields = protoFields(block);
	const dec = new TextDecoder();
	const idx = fields.filter((f) => f.no === 1).findIndex((f) => dec.decode(f.bytes!) === "holder");
	if (idx < 0) return [];
	const out: Uint8Array[] = [];
	for (const f of fields) {
		if (f.no !== 4 || !f.bytes) continue;
		const pred = protoFields(f.bytes).find((x) => x.no === 1)?.bytes;
		if (!pred) continue;
		const pf = protoFields(pred);
		const terms = pf.filter((x) => x.no === 2);
		if (pf.find((x) => x.no === 1)?.varint !== SYMBOL_OFFSET + idx || terms.length !== 1) continue;
		const value = protoFields(terms[0]!.bytes!).find((x) => x.no === 5)?.bytes;
		if (value) out.push(value.slice());
	}
	return out;
}

/**
 * Revocation-IDs (8.8) direkt aus dem Protobuf: die Signatur jedes Blocks, Authority
 * zuerst. Ohne Prüfung der Signaturen; für Auskunft und Löschung (14.4).
 */
export function tokenRevocationIds(token: Uint8Array): Uint8Array[] {
	const top = protoFields(token);
	const ordered = [...top.filter((f) => f.no === 2), ...top.filter((f) => f.no === 3)];
	return ordered.map((s) => {
		const sig = s.bytes && protoFields(s.bytes).find((f) => f.no === 3)?.bytes;
		if (!sig) throw wireError("token-format", "SignedBlock ohne Signatur");
		return sig.slice();
	});
}

/** Die Exporte von `biscuit-wasm` (Klassen der Bibliothek; ohne eigene Typen). */
export type BiscuitLib = Record<string, any>;

let loading: Promise<BiscuitLib> | undefined;

/** WebAssembly der Laufzeit (lib es2024 bringt keine Typen dafür mit). */
const Wasm = (globalThis as unknown as { WebAssembly: BiscuitLib }).WebAssembly;

/**
 * Lädt `biscuit-wasm` einmal pro Prozess: das WASM selbst kompiliert und instanziiert,
 * damit Node weder ein Flag braucht noch eine ExperimentalWarning ausgibt. Die Zeile
 * „biscuit-wasm loading“, die die Bibliothek beim Start ausgibt, wird unterdrückt.
 */
export function loadBiscuit(): Promise<BiscuitLib> {
	loading ??= (async () => {
		const dir = dirname(fileURLToPath(import.meta.resolve("@biscuit-auth/biscuit-wasm")));
		const bg: BiscuitLib = await import(pathToFileURL(join(dir, "biscuit_bg.js")).href);
		const mod = await Wasm.compile(readFileSync(join(dir, "biscuit_bg.wasm")));
		const imports: Record<string, BiscuitLib> = { "./biscuit_bg.js": bg };
		for (const { module } of Wasm.Module.imports(mod) as Array<{ module: string }>) {
			imports[module] ??= await import(pathToFileURL(join(dir, module)).href);
		}
		const instance = await Wasm.instantiate(mod, imports);
		bg.__wbg_set_wasm(instance.exports);
		const log = console.log;
		console.log = (...a: unknown[]) => {
			if (a[0] !== "biscuit-wasm loading") log(...a);
		};
		try {
			(instance.exports as { __wbindgen_start?: () => void }).__wbindgen_start?.();
		} finally {
			console.log = log;
		}
		return bg;
	})();
	return loading;
}
