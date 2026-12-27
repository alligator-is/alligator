// One version for npm and crates.io, the same in every file that names it (PLANUNG PUB2): a
// forgotten one would send people to a version that does not exist.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const skip = !existsSync(join(root, "Cargo.lock")) && "only in a checkout of the repository";

/** What `pattern` finds in a file, by its first group; at least once. */
function found(file: string, pattern: RegExp): string[] {
	const all = [...read(file).matchAll(pattern)].map((m) => m[1]!);
	assert.ok(all.length > 0, `${file}: nothing like ${pattern}`);
	return all;
}

test("versions: packages, guides and READMEs name the same", { skip }, () => {
	const { version } = JSON.parse(read("js/package.json")) as { version: string };
	const lock = JSON.parse(read("js/package-lock.json")) as { version: string; packages: Record<string, { version: string }> };
	const named: [string, string[]][] = [
		["js/package-lock.json", [lock.version, lock.packages[""]!.version]],
		["rust/Cargo.toml", found("rust/Cargo.toml", /^version = "(.+)"$/gm)],
		["cli/Cargo.toml", [...found("cli/Cargo.toml", /^version = "(.+)"$/gm), ...found("cli/Cargo.toml", /package = "alligator-is", version = "([^"]+)"/g)]],
		["ui/src-tauri/Cargo.toml", found("ui/src-tauri/Cargo.toml", /package = "alligator-is", version = "([^"]+)"/g)],
		["Cargo.lock", found("Cargo.lock", /name = "alligator-is(?:-cli)?"\nversion = "(.+)"/g)],
		["website/lib/install.ts", found("website/lib/install.ts", /VERSION = "(.+)"/g)],
	];
	const command = /cargo (?:add|install|binstall) alligator-is(?:-cli)?@?([^\s`|]*)/g;
	for (const file of ["README.md", "README.de.md", "README.fr.md", "README.it.md", "README.es.md", "rust/README.md", "cli/README.md"]) named.push([file, found(file, command)]);
	for (const [file, versions] of named) assert.deepEqual([...new Set(versions)], [version], file);
	// on npm `latest` is the predecessor until 2.0.0
	const npm = version.includes("-") ? "alligator@next" : "alligator";
	for (const file of ["README.md", "README.de.md", "README.fr.md", "README.it.md", "README.es.md", "js/README.md", "website/lib/install.ts"]) assert.deepEqual([...new Set(found(file, /npm install (alligator[^\s`"]*)/g))], [npm], file);
});
