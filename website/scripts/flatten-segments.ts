/**
 * Fixes the prefetch files of the static export when it was built on Windows.
 *
 * The client router asks for files such as `help/__next.help.__PAGE__.txt`. On Windows,
 * `next build` writes `help/__next.help/__PAGE__.txt` instead (the segment path keeps its
 * backslashes, which become folders), so prefetching gets 404. This moves each such file to its
 * dotted name. On other systems there is nothing to do.
 *
 *   node scripts/flatten-segments.ts [folder=out]
 */
import { readdirSync, renameSync, rmSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"

const root = process.argv[2] ?? "out"

function files(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name)
		return statSync(path).isDirectory() ? files(path) : [path]
	})
}

/** Folders named `__next.*` below `dir`, outside `_next/`. */
function segmentDirs(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name)
		if (!statSync(path).isDirectory() || name === "_next") return []
		return name.startsWith("__next.") ? [path] : segmentDirs(path)
	})
}

let moved = 0
for (const dir of segmentDirs(root)) {
	for (const file of files(dir)) {
		const dotted = `${dir}.${relative(dir, file).split(sep).join(".")}`
		renameSync(file, dotted)
		moved++
	}
	rmSync(dir, { recursive: true })
}
if (moved > 0) console.log(`flatten-segments: renamed ${moved} prefetch files in ${root}/`)
