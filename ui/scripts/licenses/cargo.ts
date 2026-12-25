/** The crates linked into a program, from `cargo metadata` (PLANUNG LZ2). */
import { execFileSync } from "node:child_process"
import { dirname } from "node:path"
import { holderOf, licenseFiles, link, type Pkg } from "./package.ts"

export type Crate = {
	id: string, name: string, version: string, license: string | null, license_file: string | null, source: string | null,
	repository: string | null, homepage: string | null, authors: string[], manifest_path: string,
}
/** The part of `cargo metadata` used here. */
export type Metadata = {
	packages: Crate[]
	workspace_members: string[]
	resolve: { nodes: { id: string, deps: { pkg: string, dep_kinds: { kind: string | null }[] }[] }[] }
}

/** Crates reachable from `names` as normal dependencies (not only for tests or build scripts), without our own. */
export function reachable(meta: Metadata, names: string[]): Crate[] {
	const crates = new Map(meta.packages.map((p) => [p.id, p]))
	const deps = new Map(meta.resolve.nodes.map((n) => [n.id, n.deps]))
	const todo = names.map((name) => {
		const own = meta.workspace_members.find((id) => crates.get(id)?.name === name)
		if (!own) throw new Error(`no crate ${name} in the workspace`)
		return own
	})
	const seen = new Set<string>()
	for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
		if (seen.has(id)) continue
		seen.add(id)
		for (const d of deps.get(id) ?? []) if (d.dep_kinds.some((k) => k.kind === null)) todo.push(d.pkg)
	}
	return [...seen].filter((id) => !meta.workspace_members.includes(id)).map((id) => crates.get(id)!)
}

/** The target triple of this computer. */
export function hostTriple(): string {
	const triple = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)?.[1]?.trim()
	if (!triple) throw new Error("rustc -vV gives no host triple")
	return triple
}

/** The third-party crates of our crates `names` for one target; `Cargo.lock` stays as it is. */
export function cargoPackages(root: string, names: string[], target: string): Pkg[] {
	const out = execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", target], {
		cwd: root, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "inherit"],
	})
	return reachable(JSON.parse(out) as Metadata, names).map((c) => {
		const url = link(c.repository ?? c.homepage ?? undefined)
		return {
			name: c.name, version: c.version, license: c.license ?? "", url: url || `https://crates.io/crates/${c.name}`,
			source: c.source?.startsWith("registry+") ? `https://crates.io/crates/${c.name}/${c.version}` : undefined,
			holder: holderOf(c.authors, url, c.name), ...licenseFiles(dirname(c.manifest_path), c.license_file ?? undefined),
		}
	})
}

/** Rust's standard library is in every program, but in no `Cargo.lock`. */
export function rustStd(): Pkg {
	return {
		name: "Rust standard library", version: execFileSync("rustc", ["-V"], { encoding: "utf8" }).split(" ")[1]!, license: "MIT OR Apache-2.0",
		url: "https://github.com/rust-lang/rust", holder: "The Rust Project Developers (see https://thanks.rust-lang.org)", texts: [], licensed: false,
	}
}
