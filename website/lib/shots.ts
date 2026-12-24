import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * A picture of the app for the guides: `public/shots/<lang>/<name>.webp`, taken in the real app by
 * `ui/scripts/help-shots.ts`. `name` is a guide (`start`) or a guide and one of its steps (`start-3`).
 */
export type Shot = { src: string; width: number; height: number }

const DIR = join(process.cwd(), "public", "shots")

/** Width and height of a WebP file: lossy (VP8), lossless (VP8L) or extended (VP8X). */
export function webpSize(b: Buffer): { width: number; height: number } {
	if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") throw new Error("not a WebP file")
	const chunk = b.toString("ascii", 12, 16)
	if (chunk === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
	if (chunk === "VP8L") {
		const bits = b.readUInt32LE(21)
		return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
	}
	if (chunk === "VP8X") return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 }
	throw new Error(`unknown WebP chunk "${chunk}"`)
}

/** The picture `name` in `lang`, if there is one. */
export function findShot(lang: string, name: string): Shot | undefined {
	const file = join(DIR, lang, `${name}.webp`)
	if (!existsSync(file)) return undefined
	return { src: `/shots/${lang}/${name}.webp`, ...webpSize(readFileSync(file)) }
}
