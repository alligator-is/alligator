/** The npm packages whose code is in the built app (PLANUNG LZ2). */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { build, type Plugin } from "vite"
import { holderOf, licenseFiles, link, type Pkg } from "./package.ts"

/** The package folder of a module, `undefined` for our own and for the few lines Vite adds itself. */
export function packageFolder(moduleId: string): string | undefined {
	return moduleId.replaceAll("\\", "/").match(/^\0?(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]
}

/** Builds the app without writing it and notes the packages of all modules, those of Monaco's workers, too. */
async function bundledFolders(ui: string): Promise<string[]> {
	const folders = new Set<string>()
	const note = (): Plugin => ({
		name: "note-packages",
		generateBundle(_, bundle) {
			for (const file of Object.values(bundle)) {
				if (file.type !== "chunk") continue
				for (const id of file.moduleIds) {
					const folder = packageFolder(id)
					if (folder) folders.add(folder)
				}
			}
		},
	})
	await build({ root: ui, logLevel: "error", build: { write: false }, plugins: [note()], worker: { plugins: () => [note()] } })
	return [...folders].sort()
}

type Manifest = {
	name: string, version: string, license?: string, homepage?: string,
	repository?: string | { url: string }, author?: string | { name: string },
}

/** A package from its folder in `node_modules`. */
export function npmPackage(folder: string): Pkg {
	const m = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Manifest
	const page = `https://www.npmjs.com/package/${m.name}`
	const url = link(typeof m.repository === "string" ? m.repository : m.repository?.url) || m.homepage || page
	const author = typeof m.author === "string" ? m.author : m.author?.name
	return {
		name: m.name, version: m.version, license: m.license ?? "", url, source: `${page}/v/${m.version}`,
		holder: holderOf(author ? [author] : [], url, m.name), ...licenseFiles(folder),
	}
}

export async function npmPackages(ui: string): Promise<Pkg[]> {
	return (await bundledFolders(ui)).map(npmPackage)
}
