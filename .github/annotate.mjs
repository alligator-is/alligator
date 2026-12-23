/**
 * Runs a command, passes its output through and ends with its exit code. If it fails, the
 * failed tests become annotations of the run: GitHub shows the log only to signed-in users, the
 * annotations to everyone (PLANUNG CI15).
 *
 * Usage: node .github/annotate.mjs <command> [arguments …]
 */
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

/** GitHub keeps ten errors per step. */
const MAX = 9;
const MAX_LINES = 40;
const MAX_CHARS = 4000;

const cut = (lines) => lines.slice(0, MAX_LINES).join("\n").trim().slice(0, MAX_CHARS);

/** From each line that matches `start` to the line before the next one that matches `end`. */
function blocks(lines, start, end) {
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const m = start.exec(lines[i]);
		if (!m) continue;
		let j = i + 1;
		while (j < lines.length && !end.test(lines[j]) && !start.test(lines[j])) j++;
		out.push({ title: m[1] ?? m[0], text: cut(lines.slice(m[1] === undefined ? i : i + 1, j)) });
		i = j - 1;
	}
	return out;
}

/** The failures in the output of `cargo test`, `go test` and `node --test`. */
export function failures(output) {
	const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
	const spec = lines.findIndex((l) => /failing tests:$/.test(l));
	const found = [
		...blocks(lines, /^---- (.+) stdout ----$/, /^failures:$/),
		...blocks(lines, /^\s*--- FAIL: (\S+)/, /^(=== |--- |FAIL|PASS|ok\s|panic: )/),
		...blocks(lines, /^(?:panic: |fatal error: |WARNING: DATA RACE).*/, /^(FAIL|=== )/),
		...(spec < 0 ? [] : blocks(lines.slice(spec), /^test at (.+)$/, /(?!)/)),
	];
	if (found.length > 0) return found;
	// Another program: its last lines say what went wrong.
	const rest = lines.filter((l) => l.trim() !== "");
	return [{ title: "last lines", text: cut(rest.slice(-MAX_LINES)) }];
}

const data = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const property = (s) => data(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** The lines that GitHub turns into annotations. */
export function annotations(output, command) {
	const all = failures(output);
	const out = all.slice(0, MAX).map((f) => `::error title=${property(f.title)}::${data(f.text || f.title)}`);
	if (all.length > MAX) out.push(`::error title=${property(command)}::${data(`${all.length - MAX} more: ${all.slice(MAX).map((f) => f.title).join(", ")}`)}`);
	return out;
}

async function main([cmd, ...args]) {
	const stdio = ["inherit", "pipe", "pipe"];
	// npm is a script under Windows and needs the shell; the arguments here have no spaces
	const child = process.platform === "win32" && cmd === "npm" ? spawn([cmd, ...args].join(" "), { stdio, shell: true }) : spawn(cmd, args, { stdio });
	const parts = [];
	child.stdout.on("data", (d) => (parts.push(d), process.stdout.write(d)));
	child.stderr.on("data", (d) => (parts.push(d), process.stderr.write(d)));
	const code = await new Promise((resolve, reject) => child.once("error", reject).once("close", (c) => resolve(c ?? 1)));
	if (code !== 0) console.log("\n" + annotations(Buffer.concat(parts).toString("utf8"), [cmd, ...args].join(" ")).join("\n"));
	process.exitCode = code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
