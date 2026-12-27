/** The pure parts of `scripts/licenses.ts`: expressions, missing files, groups, the file (PLANUNG LZ2). */
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { reachable, type Metadata } from "./cargo.ts"
import { insidePackages, staticParts } from "./inside.ts"
import { packageFolder } from "./npm.ts"
import { holderOf, licenseFiles, link, normalize, type Pkg } from "./package.ts"
import { addMissingTexts, groupTexts, licenseProblems, renderLicenses, sortPackages } from "./render.ts"
import { chosenLicenses, parseSpdx } from "./spdx.ts"

const pkg = (name: string, more: Partial<Pkg> = {}): Pkg => ({
	name, version: "1.0.0", license: "MIT", url: `https://example.org/${name}`, source: `https://crates.io/crates/${name}/1.0.0`,
	holder: "Ada", texts: [`MIT, ${name}`], licensed: true, ...more,
})

test("expressions: AND before OR, brackets, WITH, Cargo's old slash", () => {
	assert.equal(parseSpdx("MIT"), "MIT")
	assert.deepEqual(parseSpdx("MIT/Apache-2.0"), { op: "OR", parts: ["MIT", "Apache-2.0"] })
	assert.deepEqual(parseSpdx("ISC OR MIT AND Zlib"), { op: "OR", parts: ["ISC", { op: "AND", parts: ["MIT", "Zlib"] }] })
	assert.deepEqual(parseSpdx("(ISC OR MIT) AND Zlib"), { op: "AND", parts: [{ op: "OR", parts: ["ISC", "MIT"] }, "Zlib"] })
	assert.equal(parseSpdx("Apache-2.0 WITH LLVM-exception"), "Apache-2.0 WITH LLVM-exception")
	for (const bad of ["", "MIT OR", "(MIT", "MIT)", "SEE LICENSE IN LICENSE.md"]) assert.throws(() => parseSpdx(bad), /unreadable/, bad)
})

test("what the Tauri bundler adds: NSIS under Windows, the media plugin under Linux", () => {
	const names = (of: string) => insidePackages([pkg(of)], "").map((p) => p.name)
	assert.deepEqual(names("alligator-is"), [])
	assert.equal(names("webview2-com-sys").filter((n) => n.includes("installer")).length, 2)
	const linux = insidePackages([pkg("webkit2gtk")], "")
	assert.ok(linux.some((p) => p.name.startsWith("gst-plugin-tauri (libgsttauriasset.so")))
	assert.deepEqual(licenseProblems(linux), [])
	assert.ok(addMissingTexts(linux, "Apache").every((p) => p.texts.length === 1 && p.texts[0]?.includes("MIT License")))
})

test("a static program for Linux names the C library and the allocator in it", () => {
	const musl = staticParts("aarch64-unknown-linux-musl")
	assert.deepEqual(licenseProblems(musl), [])
	const texts = addMissingTexts(musl, "Apache").map((p) => p.texts[0]!)
	assert.match(texts[0]!, /MIT License[^]*Rich Felker/)
	assert.match(texts[1]!, /MIT License[^]*Microsoft Corporation, Daan Leijen/)
	for (const other of ["x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc"]) assert.deepEqual(staticParts(other), [])
})

test("allow list: every part of an AND, one of an OR; MPL-2.0 only without another choice", () => {
	assert.deepEqual(chosenLicenses("Apache-2.0 OR MIT"), ["MIT"])
	assert.deepEqual(chosenLicenses("MIT OR Apache-2.0 OR LGPL-2.1-or-later"), ["MIT"])
	assert.deepEqual(chosenLicenses("(MIT OR Apache-2.0) AND Unicode-3.0"), ["MIT", "Unicode-3.0"])
	assert.deepEqual(chosenLicenses("(MPL-2.0 OR Apache-2.0)"), ["Apache-2.0"])
	assert.deepEqual(chosenLicenses("MPL-2.0"), ["MPL-2.0"])
	for (const no of ["GPL-3.0-only", "MIT AND GPL-3.0-only", "LGPL-2.1-or-later OR AGPL-3.0-only", "Apache-2.0 WITH other-exception", "", "UNLICENSED"]) {
		assert.equal(chosenLicenses(no), undefined, no)
	}
	const problems = licenseProblems([pkg("good"), pkg("copyleft", { license: "GPL-3.0-only" }), pkg("silent", { license: "" })])
	assert.equal(problems.length, 2)
	assert.match(problems[0]!, /copyleft 1\.0\.0.*GPL-3\.0-only/)
	assert.match(problems[1]!, /silent 1\.0\.0.*missing/)
})

test("groups: a text once, also with other line breaks; the texts of many packages first", () => {
	const groups = groupTexts([pkg("a", { texts: ["only a"] }), pkg("b", { texts: ["the same\ntext", "the same text"] }), pkg("c", { texts: ["the  same text"] })])
	assert.deepEqual(groups.map((g) => [g.text, g.pkgs.map((p) => p.name)]), [["the same\ntext", ["b", "c"]], ["only a", ["a"]]])
	assert.deepEqual(sortPackages([pkg("b"), pkg("B"), pkg("a", { version: "2.0.0" }), pkg("a"), pkg("b")]).map((p) => p.name + p.version), ["a1.0.0", "a2.0.0", "B1.0.0", "b1.0.0"])
})

test("without a license file: the usual text with the copyright holder", () => {
	const mpl = "Mozilla Public License Version 2.0\n…"
	const none = { texts: [], licensed: false }
	const [mit, both, bsd, apache, moz] = addMissingTexts([
		pkg("mit", none), pkg("both", { ...none, license: "Apache-2.0 AND ISC", texts: ["NOTICE of both"] }), pkg("bsd", { ...none, license: "BSD-3-Clause" }),
		pkg("apache", { ...none, license: "Apache-2.0" }), pkg("moz", { ...none, license: "MPL-2.0" }), pkg("full", { license: "MPL-2.0", texts: [mpl] }),
	], "APACHE TEXT")
	assert.match(mit!.texts[0]!, /^MIT License\n\nCopyright \(c\) Ada\n\nPermission is hereby granted/)
	assert.deepEqual([both!.texts[0], both!.texts[1]], ["NOTICE of both", "APACHE TEXT"])
	assert.match(both!.texts[2]!, /^ISC License/)
	assert.match(bsd!.texts[0]!, /3\. Neither the name/)
	assert.deepEqual(apache!.texts, ["APACHE TEXT"])
	assert.deepEqual(moz!.texts, [mpl])
	// nothing to take the text from: better no file than one with a gap
	assert.throws(() => addMissingTexts([pkg("moz", { ...none, license: "MPL-2.0" })], "APACHE TEXT"), /moz 1\.0\.0.*MPL-2\.0/)
})

test("the file: packages, MPL-2.0 with its source, packages without a file; the same for any order", () => {
	const pkgs = [pkg("css", { license: "MPL-2.0", texts: ["Mozilla Public License Version 2.0"] }), pkg("zeta"), pkg("bare", { texts: ["MIT, usual"], licensed: false })]
	const render = (list: Pkg[]) => {
		const sorted = sortPackages(list)
		return renderLicenses("Licenses", sorted, sorted.filter((p) => !p.licensed))
	}
	const text = render(pkgs)
	assert.equal(render([...pkgs].reverse()), text)
	assert.ok(!text.includes("\r"))
	assert.match(text, /3 packages with 3 different license/)
	assert.match(text, /We did not change them[^]*css 1\.0\.0 \| https:\/\/crates\.io\/crates\/css\/1\.0\.0/)
	assert.match(text, /Packages without a license file[^]*bare 1\.0\.0 \| MIT \| https:\/\/example\.org\/bare/)
	assert.match(text, /zeta 1\.0\.0 \| MIT \| https:\/\/example\.org\/zeta\n-+\n\nMIT, zeta\n/)
	assert.throws(() => render([pkg("fork", { license: "MPL-2.0", source: undefined })]), /fork.*where is its source/)
	assert.doesNotMatch(render([pkg("zeta")]), /Mozilla|without a license file/)
})

test("license files of a package: also in subfolders, no code; notices alone are no license", () => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-licenses-"))
	try {
		const write = (path: string, text: string) => {
			mkdirSync(join(dir, path, ".."), { recursive: true })
			writeFileSync(join(dir, path), text)
		}
		write("src/license.rs", "code")
		write("LICENSE.spdx", "data")
		write("NOTICE", "notice")
		assert.deepEqual(licenseFiles(dir), { texts: ["notice"], licensed: false })
		assert.deepEqual(licenseFiles(dir, "src/license.rs"), { texts: ["notice", "code"], licensed: true })
		write("LICENSE-MIT", "\uFEFFmit  \r\ntext\r\n\r\n")
		write("third_party/fiat/LICENCE", "fiat")
		write("LICENSES/ISC.txt", "isc")
		write("node_modules/other/LICENSE", "not ours")
		assert.deepEqual(licenseFiles(dir), { texts: ["mit\ntext", "isc", "notice", "fiat"], licensed: true })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test("small helpers: text, links, names, folders of modules", () => {
	assert.equal(normalize("\n  Apache \r\n\f\r\nend\n\n"), "  Apache\n\nend")
	assert.equal(link("git+https://github.com/a/b.git"), "https://github.com/a/b")
	assert.equal(link(undefined), "")
	assert.equal(holderOf(["Ada <ada@example.org>", "Bob (https://example.org)"], "", "x"), "Ada, Bob")
	assert.equal(holderOf([], "https://example.org/x", "x"), "the authors of https://example.org/x")
	assert.equal(packageFolder("C:\\app\\node_modules\\@scope\\a\\lib\\x.js"), "C:/app/node_modules/@scope/a")
	assert.equal(packageFolder("\0/app/node_modules/a/node_modules/b/x.js?commonjs"), "/app/node_modules/a/node_modules/b")
	assert.equal(packageFolder("/app/src/main.tsx"), undefined)
	assert.equal(packageFolder("\0vite/preload-helper.js"), undefined)
})

test("crates: normal dependencies only, without our own", () => {
	const crate = (id: string) => ({ id, name: id, version: "1.0.0", license: "MIT", license_file: null, source: null, repository: null, homepage: null, authors: [], manifest_path: "" })
	const dep = (pkg: string, ...kinds: (string | null)[]) => ({ pkg, dep_kinds: kinds.map((kind) => ({ kind })) })
	const meta: Metadata = {
		packages: ["cli", "lib", "a", "b", "test", "build", "both"].map(crate), workspace_members: ["cli", "lib"],
		resolve: { nodes: [
			{ id: "cli", deps: [dep("lib", null), dep("test", "dev"), dep("build", "build"), dep("both", "dev", null)] },
			{ id: "lib", deps: [dep("a", null)] }, { id: "a", deps: [dep("b", null)] }, { id: "b", deps: [dep("a", null)] },
		] },
	}
	assert.deepEqual(reachable(meta, ["cli"]).map((c) => c.name).sort(), ["a", "b", "both"])
	assert.throws(() => reachable(meta, ["a"]), /no crate a in the workspace/)
})
