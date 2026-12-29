/**
 * Biscuit (SPEC 8): precheck of a token without the library (8.2) and loading of
 * `biscuit-wasm` without flag and without warning (A.5). Only data and functions.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { equalBytes } from "./bytes.ts";
import { alligatorError } from "./errors.ts";

/** Limits of the precheck (SPEC 9.2). */
export type TokenLimits = { maxSize: number; maxBlocks: number };
/** Recommended limits from SPEC 9.2: a token has at most 4096 bytes and 8 blocks. */
export const DEFAULT_TOKEN_LIMITS: TokenLimits = { maxSize: 4096, maxBlocks: 8 };

/** The only allowed block version (Datalog v3.0, SPEC 8.2). */
export const BLOCK_VERSION = 3;

type Field = { no: number; wire: number; varint?: number; bytes?: Uint8Array };

/** Reads the fields of a protobuf message; throws `token-format` on broken data. */
function protoFields(buf: Uint8Array): Field[] {
	const bad = () => alligatorError("token-format", "token is not valid protobuf");
	const out: Field[] = [];
	let i = 0;
	const varint = (): number => {
		let v = 0;
		for (let shift = 0; ; shift += 7) {
			// int64 comes with up to 10 bytes; large values are only approximate here (enough for checking).
			if (i >= buf.length || shift > 63) throw bad();
			const b = buf[i++]!;
			// The tenth byte holds only the highest bit; the libraries refuse more as well.
			if (shift === 63 && b > 1) throw bad();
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
 * Binary operations a token may use (SPEC 8.2): comparisons, `contains`, `starts_with`, `ends_with`, `-`, `*`,
 * `/`, `and`, `or`. Not `matches` (8), `+` (9, it also joins strings), `intersection` (15) and `union` (16):
 * each may take any time, and the library counts it as one step (PLANUNG TK7).
 */
const BINARY = new Set([0, 1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 13, 14]);

/**
 * Allowed fields per protobuf message: Datalog v3.0, as in the schema of biscuit-go v2.2.3.
 * Entry: [wire type, submessage, largest enum value or all allowed ones].
 */
type Rule = [wire: number, sub?: string | number | ReadonlySet<number>];
const V30: Record<string, Record<number, Rule>> = {
	// Without field 1, rootKeyId: no signature covers it, so anybody could write one token in many ways (PLANUNG TK6).
	Biscuit: { 2: [2, "SignedBlock"], 3: [2, "SignedBlock"], 4: [2] },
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
	Binary: { 1: [0, BINARY] },
};
const ONE_OF = new Set(["Term", "SetTerm", "Op"]);
/**
 * Fields that may occur more than once. Every other field occurs at most once: of a repeated one
 * the libraries use the last, and a reader that uses the first would see content that nobody signed.
 */
const V30_REPEATED: Record<string, number[]> = {
	Biscuit: [3],
	Block: [1, 4, 5, 6],
	Rule: [2, 3],
	Check: [1],
	Predicate: [2],
	Set: [1],
	Expression: [1],
};

/** Checks a message and those in it; `look` sees the fields of each one. */
function checkV30(buf: Uint8Array, type: string, look?: (type: string, fields: Field[]) => void): void {
	const rules = V30[type]!;
	const fields = protoFields(buf);
	if (ONE_OF.has(type) && fields.length !== 1) throw alligatorError("token-format", `${type} needs exactly one content`);
	if (type === "Set") {
		// Like biscuit-go: not empty, all elements of the same type.
		const kinds = new Set(fields.map((f) => protoFields(f.bytes ?? new Uint8Array()).map((x) => x.no).join()));
		if (fields.length === 0 || kinds.size !== 1) throw alligatorError("token-version", "set empty or with mixed types");
	}
	look?.(type, fields);
	const seen = new Set<number>();
	for (const f of fields) {
		const rule = rules[f.no];
		if (!rule) throw alligatorError("token-version", `${type}: field ${f.no} is not part of Datalog v3.0`);
		if (rule[0] !== f.wire) throw alligatorError("token-format", `${type}: field ${f.no} with wrong type`);
		if (seen.has(f.no) && !V30_REPEATED[type]?.includes(f.no)) throw alligatorError("token-format", `${type}: field ${f.no} more than once`);
		seen.add(f.no);
		const sub = rule[1];
		if ((typeof sub === "number" && f.varint! > sub) || (sub instanceof Set && !sub.has(f.varint))) throw alligatorError("token-version", `${type}: value ${f.varint} is not part of Datalog v3.0`);
		if (typeof sub === "string") checkV30(f.bytes!, sub, look);
	}
}

/**
 * Precheck per SPEC 8.2 before the Biscuit library sees the token: size, number
 * of blocks and version of each block. Returns the versions (authority first) or
 * throws `token-size`, `token-blocks`, `token-version` or `token-format`. It does not
 * check signatures.
 */
export function tokenPrecheck(token: Uint8Array, limits: TokenLimits = DEFAULT_TOKEN_LIMITS): number[] {
	if (token.length > limits.maxSize) throw alligatorError("token-size", `token has ${token.length} bytes, allowed are ${limits.maxSize}`);
	const top = protoFields(token);
	const signed = top.filter((f) => f.no === 2 || f.no === 3);
	const authority = top.filter((f) => f.no === 2);
	if (authority.length !== 1 || signed.some((f) => !f.bytes)) throw alligatorError("token-format", "token needs exactly one authority block");
	if (signed.length > limits.maxBlocks) throw alligatorError("token-blocks", `token has ${signed.length} blocks, allowed are ${limits.maxBlocks}`);
	const ordered = [authority[0]!, ...top.filter((f) => f.no === 3)];
	const versions = ordered.map((s) => {
		const block = protoFields(s.bytes!).find((f) => f.no === 1)?.bytes;
		if (!block) throw alligatorError("token-format", "SignedBlock without block");
		const version = protoFields(block).find((f) => f.no === 3)?.varint ?? 0;
		if (version !== BLOCK_VERSION) throw alligatorError("token-version", `block with version ${version}, only ${BLOCK_VERSION} is allowed`);
		return version;
	});
	// The version alone is not enough: biscuit-auth writes e.g. arrays ([…], Datalog 3.3)
	// into blocks with version 3. Therefore all fields are checked against v3.0.
	checkV30(token, "Biscuit");
	return versions;
}

/**
 * Symbols of all blocks (field `symbols` in the block protobuf), e.g. to see whether a
 * token uses the predicate `arg` (SPEC 8.5, cache). Expects a prechecked token.
 */
export function tokenSymbols(token: Uint8Array): string[] {
	const dec = new TextDecoder("utf-8", { fatal: true });
	const out: string[] = [];
	for (const s of protoFields(token).filter((f) => f.no === 2 || f.no === 3)) {
		const block = protoFields(s.bytes!).find((f) => f.no === 1)?.bytes;
		if (!block) throw alligatorError("token-format", "SignedBlock without block");
		for (const f of protoFields(block)) {
			if (f.no !== 1) continue;
			if (!f.bytes) throw alligatorError("token-format", "symbol is not a string");
			try {
				out.push(dec.decode(f.bytes));
			} catch {
				throw alligatorError("token-format", "symbol is not UTF-8");
			}
		}
	}
	return out;
}

/**
 * How much more than an ordinary one a step of the library may cost with this token (SPEC 9.2, PLANUNG TK7):
 * with every fact it looks at, it copies all variables of the rule, and with them the sets they stand
 * for; `contains` reads a string to its end. 1 for an ordinary token. Expects a prechecked token.
 */
export function tokenWeight(token: Uint8Array): number {
	const most = { vars: 1, longest: 0 };
	let elems = 0;
	checkV30(token, "Biscuit", (type, fields) => {
		if (type === "Set") elems += fields.length;
		if (type === "Block") for (const f of fields) if (f.no === 1) most.longest = Math.max(most.longest, f.bytes?.length ?? 0);
		if (type !== "Rule") return;
		// how often a variable stands in the body
		const terms = fields.flatMap((f) => (f.no === 2 && f.bytes ? protoFields(f.bytes) : [])).filter((f) => f.no === 2 && f.bytes);
		most.vars = Math.max(most.vars, terms.filter((t) => protoFields(t.bytes!)[0]?.no === 1).length);
	});
	return 1 + Math.floor(most.vars ** 2 / 256) + Math.floor((most.vars * elems) / 32) + Math.floor(most.longest / 512);
}

/** The symbol `time` among Biscuit's fixed ones. */
const TIME_SYMBOL = 5;

/**
 * The second (since 1970) from which on a token certainly holds no more (SPEC 8.10, PLANUNG RE2): the
 * earliest of its checks `check if time($t), $t < …` (or `<=`), in any block, also with more conditions.
 * A check with several alternatives (`or`) does not count, nor does any other form: `undefined`.
 * Directly from the protobuf. Expects a prechecked token.
 */
export function tokenEndOf(token: Uint8Array): number | undefined {
	return endIn(token, "Biscuit");
}

/** The same only from the authority block: the end that also holds for a copy without the other blocks. */
export function authorityEnd(token: Uint8Array): number | undefined {
	return endIn(protoFields(token).find((f) => f.no === 2)?.bytes ?? new Uint8Array(), "SignedBlock");
}

function endIn(message: Uint8Array, kind: string): number | undefined {
	let end: number | undefined;
	checkV30(message, kind, (type, fields) => {
		if (type !== "Check") return;
		const queries = fields.filter((f) => f.no === 1);
		const at = queries.length === 1 ? queryEnd(protoFields(queries[0]!.bytes!)) : undefined;
		if (at !== undefined && (end === undefined || at < end)) end = at;
	});
	return end;
}

function queryEnd(rule: Field[]): number | undefined {
	const times = new Set<number>();
	for (const f of rule) {
		if (f.no !== 2) continue;
		const pred = protoFields(f.bytes!);
		const terms = pred.filter((x) => x.no === 2);
		if (pred.find((x) => x.no === 1)?.varint !== TIME_SYMBOL || terms.length !== 1) continue;
		const v = protoFields(terms[0]!.bytes!)[0];
		if (v?.no === 1) times.add(v.varint!);
	}
	let end: number | undefined;
	for (const f of rule) {
		if (f.no !== 3) continue;
		const ops = protoFields(f.bytes!).map((op) => protoFields(op.bytes!)[0]);
		if (ops.length !== 3 || ops[0]?.no !== 1 || ops[1]?.no !== 1 || ops[2]?.no !== 3) continue;
		const [left, right] = [protoFields(ops[0].bytes!)[0], protoFields(ops[1].bytes!)[0]];
		const op = protoFields(ops[2].bytes!)[0]?.varint;
		if (left?.no !== 1 || !times.has(left.varint!) || right?.no !== 4 || (op !== 0 && op !== 2)) continue;
		const at = Math.min(right.varint! + (op === 2 ? 1 : 0), Number.MAX_SAFE_INTEGER);
		if (end === undefined || at < end) end = at;
	}
	return end;
}

/** First symbol of a block; 0–27 are Biscuit's fixed symbols. */
const SYMBOL_OFFSET = 1024;

/**
 * Peer IDs from the facts `holder(hex:…)` of the authority block (SPEC 8.3, 8.10), directly from
 * the protobuf. Expects a prechecked token.
 */
export function tokenHolders(token: Uint8Array): Uint8Array[] {
	const authority = protoFields(token).find((f) => f.no === 2)?.bytes;
	const block = authority && protoFields(authority).find((f) => f.no === 1)?.bytes;
	if (!block) throw alligatorError("token-format", "token without authority block");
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

/** Fixed symbols 0–27 of Biscuit v3: they are not in the symbol table of the block. */
const DEFAULT_SYMBOLS = ["read", "write", "resource", "operation", "right", "time", "role", "owner", "tenant", "namespace", "user", "team", "service", "admin", "email", "group", "member", "ip_address", "client", "client_ip", "domain", "path", "version", "cluster", "node", "hostname", "nonce", "query"];

/**
 * The issuers a token is bound to (SPEC 8.13, PLANUNG DK33): the root IDs from the check
 * `check if mandate(hex:…)` of the authority block, also with several alternatives (`or`). It counts only under a
 * mandate of one of them. `undefined`: no check of this form. Directly from the protobuf: so a node knows it
 * before it asks the library, also when it admits a peer. Expects a prechecked token.
 */
export function tokenMandateFrom(token: Uint8Array): Uint8Array[] | undefined {
	const authority = protoFields(token).find((f) => f.no === 2)?.bytes;
	const block = authority && protoFields(authority).find((f) => f.no === 1)?.bytes;
	if (!block) throw alligatorError("token-format", "token without authority block");
	const fields = protoFields(block);
	const dec = new TextDecoder();
	const idx = fields.filter((f) => f.no === 1).findIndex((f) => dec.decode(f.bytes!) === "mandate");
	if (idx < 0) return undefined;
	let out: Uint8Array[] | undefined;
	for (const check of fields) {
		if (check.no !== 6) continue;
		const ids = protoFields(check.bytes!).map((q) => mandateIn(protoFields(q.bytes!), SYMBOL_OFFSET + idx));
		if (!ids.every((id) => id !== undefined)) continue;
		const named = ids as Uint8Array[];
		out = out ? out.filter((a) => named.some((b) => equalBytes(a, b))) : named;
	}
	return out;
}

/** The ID from a query that is only `mandate(hex:…)`. */
function mandateIn(rule: Field[], symbol: number): Uint8Array | undefined {
	const body = rule.filter((f) => f.no === 2);
	if (body.length !== 1 || rule.some((f) => f.no === 3)) return undefined;
	const pred = protoFields(body[0]!.bytes!);
	const terms = pred.filter((x) => x.no === 2);
	if (pred.find((x) => x.no === 1)?.varint !== symbol || terms.length !== 1) return undefined;
	return protoFields(terms[0]!.bytes!).find((x) => x.no === 5)?.bytes?.slice();
}

/**
 * Group names from the facts `group("…")` of the authority block (SPEC 8.3, PLANUNG GZ3),
 * directly from the protobuf, sorted and without duplicates. Rules, other blocks and facts with
 * other terms do not count. Expects a prechecked token.
 */
export function tokenGroups(token: Uint8Array): string[] {
	const authority = protoFields(token).find((f) => f.no === 2)?.bytes;
	const block = authority && protoFields(authority).find((f) => f.no === 1)?.bytes;
	if (!block) throw alligatorError("token-format", "token without authority block");
	const fields = protoFields(block);
	const dec = new TextDecoder();
	const own = fields.filter((f) => f.no === 1).map((f) => dec.decode(f.bytes!));
	const symbol = (n: number): string | undefined => (n < SYMBOL_OFFSET ? DEFAULT_SYMBOLS[n] : own[n - SYMBOL_OFFSET]);
	const out = new Set<string>();
	for (const f of fields) {
		if (f.no !== 4 || !f.bytes) continue;
		const pred = protoFields(f.bytes).find((x) => x.no === 1)?.bytes;
		if (!pred) continue;
		const pf = protoFields(pred);
		const name = pf.find((x) => x.no === 1)?.varint;
		const terms = pf.filter((x) => x.no === 2);
		if (name === undefined || symbol(name) !== "group" || terms.length !== 1) continue;
		const str = protoFields(terms[0]!.bytes!).find((x) => x.no === 3)?.varint;
		const value = str === undefined ? undefined : symbol(str);
		if (value !== undefined) out.add(value);
	}
	return [...out].sort();
}

/**
 * Revocation IDs (8.8) directly from the protobuf: the signature of each block, authority
 * first. Without checking the signatures; for data access and erasure (13.4).
 */
export function tokenRevocationIds(token: Uint8Array): Uint8Array[] {
	const top = protoFields(token);
	const ordered = [...top.filter((f) => f.no === 2), ...top.filter((f) => f.no === 3)];
	return ordered.map((s) => {
		const sig = s.bytes && protoFields(s.bytes).find((f) => f.no === 3)?.bytes;
		if (!sig) throw alligatorError("token-format", "SignedBlock without signature");
		return sig.slice();
	});
}

/** The exports of `biscuit-wasm` (classes of the library; without own types). */
export type BiscuitLib = Record<string, any>;

let loading: Promise<BiscuitLib> | undefined;

/** WebAssembly of the runtime (lib es2024 ships no types for it). */
const Wasm = (globalThis as unknown as { WebAssembly: BiscuitLib }).WebAssembly;

/**
 * Loads `biscuit-wasm` once per process: compiles and instantiates the WASM itself,
 * so that Node neither needs a flag nor prints an ExperimentalWarning. The line
 * "biscuit-wasm loading" that the library prints at start is suppressed.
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
