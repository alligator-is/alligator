/**
 * `access.datalog` (SPEC 8.4, 8.9): local group rights, read strictly, and their datalog text.
 */
import { alligatorError } from "./errors.ts";
import { NAME_PATTERN } from "./roots.ts";

// ---------------------------------------------------------------------------
// access.datalog (SPEC 8.4, 8.9)

/** Local group right: `group_right(g, m)` or `group_prefix(g, p)`. */
export type AccessFact = { kind: "group_right" | "group_prefix"; group: string; value: string };

/** Maximum number of facts in `access.datalog`. */
export const MAX_ACCESS_FACTS = 10_000;

/**
 * Reads `access.datalog`. Only `group_right("g", "m");` and
 * `group_prefix("g", "p");` with names per SPEC 8.3 plus comments `// …` are allowed. Errors
 * name the line (`access-syntax`).
 */
export function parseAccess(text: string): AccessFact[] {
	const facts: AccessFact[] = [];
	let i = 0;
	let line = 1;
	const fail = (msg: string): never => {
		const e = alligatorError("access-syntax", `access.datalog, line ${line}: ${msg}`) as Error & { line?: number };
		e.line = line;
		throw e;
	};
	const skip = () => {
		for (;;) {
			const c = text[i];
			if (c === "\n") {
				line++;
				i++;
			} else if (c === " " || c === "\t" || c === "\r") i++;
			else if (c === "/" && text[i + 1] === "/") while (i < text.length && text[i] !== "\n") i++;
			else return;
		}
	};
	const expect = (ch: string) => {
		skip();
		if (text[i] !== ch) fail(`"${ch}" expected`);
		i++;
	};
	const ident = (): string => {
		skip();
		const m = /^[a-z_]+/.exec(text.slice(i, i + 32));
		if (!m) fail("fact expected (group_right or group_prefix)");
		i += m![0].length;
		return m![0];
	};
	const string = (): string => {
		skip();
		if (text[i] !== '"') fail("string expected");
		const end = text.indexOf('"', i + 1);
		const nl = text.indexOf("\n", i + 1);
		if (end < 0 || (nl >= 0 && nl < end)) fail("string not terminated");
		const s = text.slice(i + 1, end);
		if (!NAME_PATTERN.test(s)) fail(`name not allowed: ${JSON.stringify(s)} (only A–Z, a–z, 0–9 and _ . : / -, at most 128 bytes)`);
		i = end + 1;
		return s;
	};
	for (;;) {
		skip();
		if (i >= text.length) return facts;
		const kind = ident();
		if (kind !== "group_right" && kind !== "group_prefix") fail(`unknown fact "${kind}"; allowed are group_right and group_prefix`);
		expect("(");
		const group = string();
		if (group === "") fail("group name is empty");
		expect(",");
		const value = string();
		if (value === "" && kind === "group_right") fail("method name is empty");
		expect(")");
		expect(";");
		if (facts.length >= MAX_ACCESS_FACTS) fail(`more than ${MAX_ACCESS_FACTS} facts`);
		facts.push({ kind: kind as AccessFact["kind"], group, value });
	}
}

/** Canonical datalog text for the authorizer: one fact per line. */
export function accessCode(facts: AccessFact[]): string {
	return facts.map((f) => `${f.kind}("${f.group}", "${f.value}");`).join("\n");
}
