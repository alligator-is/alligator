// The sections of the specification are numbered without a gap, and every reference to one names
// a section that exists: in the specification, its translations, the code, the examples and the
// website (PLANUNG NR1). The plan and its archive are left out: they have sections of their own and
// name old ones.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const skip = !existsSync(join(root, ".git")) && "only in a checkout with Git";

/** The numbers of all sections, in their order: "12", "12.3", "A", "A.5". Drafts ("0.9 → …") are none. */
function sectionsOf(spec: string): string[] {
	const heading = /^#{2,3} (?:(\d+)\. |(\d+\.\d+) |([A-E]\.\d+) |\p{L}+ ([A-E])(?: ?:| –))/gmu;
	return [...spec.matchAll(heading)].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4])!).filter((n) => !n.startsWith("0."));
}

const number = String.raw`(?:\d{1,2}(?:\.\d{1,2})?|[A-E]\.\d{1,2})(?!\w|\.\d)`;
const list = `${number}(?:(?:, |/|–| (?:and|to|und|bis|et|à|e|y|a) )${number})*`;
/** `SPEC 9.3, 13.3` */
const named = new RegExp(String.raw`\bSPEC(?:\.md)?\s(${list})`, "g");
/** `(6.5, 12.3)`, `(12.3, PLANUNG …)`, but no arguments of a function: `plain(7.0, 8.0)` */
const brackets = new RegExp(String.raw`(?<![\w)\]>])\((${list})(?=[),;:])`, "g");
/** `section 12`, `Abschnitte 8 und 9`: elsewhere than in the specification mostly of an RFC */
const word = new RegExp(String.raw`\b(?:[Aa]bschnitte?n?|[Ss]ections?|[Ss]ecci(?:ón|ones)|[Ss]ezion[ei])\s(${list})`, "g");
/** What stands before a section of another document. */
const foreign = /(?:RFC \d+|PLANUNG(?:-ARCHIV)?(?:\.md)?|Noise[^.()]{0,30})[,\s(]*$/;

/** All references to sections in a text, with their lines. */
function references(text: string, spec: boolean): Array<{ number: string; line: number }> {
	const out: Array<{ number: string; line: number }> = [];
	for (const form of spec ? [named, brackets, word] : [named, brackets]) {
		for (const m of text.matchAll(form)) {
			if (foreign.test(text.slice(Math.max(0, m.index - 45), m.index)) || (form === brackets && !/\w\.\d/.test(m[1]!))) continue;
			const line = text.slice(0, m.index).split("\n").length;
			for (const n of m[1]!.match(new RegExp(number, "g"))!) if (!n.startsWith("0")) out.push({ number: n, line });
		}
	}
	return out;
}

const specs = ["spec/SPEC.md", ...["en", "fr", "it", "es"].map((l) => `spec/SPEC.${l}.md`)];

test("the sections of the specification are numbered without a gap", { skip }, () => {
	for (const file of specs) {
		let chapter = 0, part = 0;
		for (const n of sectionsOf(read(file))) {
			if (/^\d+$/.test(n)) [chapter, part] = [chapter + 1, 0];
			else if (/^\d/.test(n)) part++;
			else break;
			assert.equal(n, part ? `${chapter}.${part}` : `${chapter}`, file);
		}
		assert.ok(chapter > 9, `${file}: ${chapter} sections`);
	}
});

test("every reference to a section of the specification names one that exists", { skip }, () => {
	const all = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0");
	const files = all.filter((f) => /\.(md|tsx?|mjs|go|rs|json|html)$/.test(f) && !/(PLANUNG(-ARCHIV)?\.md|lock\.json)$/.test(f) && existsSync(join(root, f)));
	const original = new Set(sectionsOf(read("spec/SPEC.md")));
	const wrong: string[] = [];
	let count = 0;
	for (const file of files) {
		const text = read(file), spec = specs.includes(file);
		const known = spec ? new Set(sectionsOf(text)) : original;
		for (const r of references(text, spec)) {
			count++;
			if (!known.has(r.number)) wrong.push(`${file}:${r.line}: no section ${r.number}`);
		}
	}
	assert.ok(count > 5000, `only ${count} references found`);
	assert.deepEqual(wrong, []);
});
