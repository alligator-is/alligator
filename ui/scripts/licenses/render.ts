/** Writes the file with the licenses of all packages of a program (PLANUNG LZ1, LZ2). */
import type { Pkg } from "./package.ts"
import { chosenLicenses } from "./spdx.ts"
import { shortText } from "./standard-texts.ts"

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

/** By name, then version, each once; independent of the language of the computer. */
export function sortPackages(pkgs: Pkg[]): Pkg[] {
	const key = (p: Pkg) => [p.name.toLowerCase(), p.name, p.version, p.source].join("\0")
	return [...new Map(pkgs.map((p) => [key(p), p])).entries()].sort((a, b) => compare(a[0], b[0])).map(([, p]) => p)
}

/** Packages whose license is not on the list, as sentences for the terminal. */
export function licenseProblems(pkgs: Pkg[]): string[] {
	return pkgs.filter((p) => !chosenLicenses(p.license)).map((p) => `${p.name} ${p.version}: license ${p.license ? `“${p.license}”` : "missing"} is not on the list`)
}

/** Whether only the MPL-2.0 is left for us: then we have to say where the source is. */
const isMpl = (p: Pkg) => chosenLicenses(p.license)?.includes("MPL-2.0") ?? false

/**
 * Gives packages without a license file the usual text of their license. The Apache text comes from
 * the caller, the long MPL from a package that brings it along. Throws when a text is missing.
 */
export function addMissingTexts(pkgs: Pkg[], apache: string): Pkg[] {
	const mpl = pkgs.flatMap((p) => p.texts).find((t) => /^\s*Mozilla Public License,? Version 2\.0/i.test(t))
	return pkgs.map((p) => {
		if (p.licensed) return p
		const texts = (chosenLicenses(p.license) ?? []).map((id) => {
			const text = id === "Apache-2.0" ? apache : id === "MPL-2.0" ? mpl : shortText(id, p.holder)
			if (!text) throw new Error(`${p.name} ${p.version} has no license file, and there is no usual text for ${id}`)
			return text
		})
		return { ...p, texts: [...p.texts, ...texts] }
	})
}

export type Group = { text: string, pkgs: Pkg[] }

/** Each text once with its packages; texts that differ only in line breaks and blanks are the same. */
export function groupTexts(pkgs: Pkg[]): Group[] {
	const groups = new Map<string, Group>()
	for (const p of pkgs) {
		for (const text of p.texts) {
			const key = text.replace(/\s+/g, " ").trim()
			const g = groups.get(key)
			if (!g) groups.set(key, { text, pkgs: [p] })
			else if (!g.pkgs.includes(p)) g.pkgs.push(p)
		}
	}
	// the texts of many packages first; `sort` keeps the order of the packages otherwise
	return [...groups.values()].sort((a, b) => b.pkgs.length - a.pkgs.length)
}

const line = (p: Pkg) => `  ${p.name} ${p.version} | ${p.license} | ${p.url}`

const HEAVY = "=".repeat(80)
const LIGHT = "-".repeat(80)

/** The whole file; `pkgs` sorted and with all texts, `without` those that had no license file. */
export function renderLicenses(title: string, pkgs: Pkg[], without: Pkg[]): string {
	const groups = groupTexts(pkgs)
	const mpl = pkgs.filter(isMpl)
	const parts = [
		HEAVY, title, HEAVY, "",
		"Alligator itself: MIT OR Apache-2.0, see LICENSE-MIT and LICENSE-APACHE.", "",
		`This program contains software of others: ${pkgs.length} packages with ${groups.length} different license`,
		"texts. Each text is below once, after the packages it belongs to (name, version, license,",
		"repository). Where a package offers a choice (OR), we use the license that asks for the least,",
		"never the MPL-2.0.", "",
	]
	if (mpl.length > 0) {
		parts.push(HEAVY, "Mozilla Public License 2.0: where the source is", HEAVY, "",
			"These packages are under the MPL-2.0. We did not change them. The source of exactly these", "versions is here:", "")
		for (const p of mpl) {
			if (!p.source) throw new Error(`${p.name} ${p.version}: MPL-2.0, but not from a registry; where is its source?`)
			parts.push(`  ${p.name} ${p.version} | ${p.source}`)
		}
		parts.push("")
	}
	if (without.length > 0) {
		parts.push(HEAVY, "Packages without a license file", HEAVY, "",
			"They name their license, but bring no file with its text. The usual text of the license is", "below for them, with the names from the package as copyright holders.", "",
			...without.map(line), "")
	}
	groups.forEach((g, i) => parts.push(HEAVY, `License text ${i + 1} of ${groups.length}`, "", ...g.pkgs.map(line), LIGHT, "", g.text, ""))
	return parts.join("\n")
}
