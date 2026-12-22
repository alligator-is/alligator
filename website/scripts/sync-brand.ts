import { copyFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

/** The app icon in the sizes the site uses: served path below `public/brand/` ← file in `ui/src-tauri/icons/`. */
const FILES: [string, string][] = [
	["logo.png", "128x128@2x.png"],
	["icon-32.png", "32x32.png"],
	["icon-64.png", "64x64.png"],
	["apple-touch-icon.png", "128x128@2x.png"],
]

/** Copies the logo of the desktop app (`ui/src-tauri/icons/`) to `<publicDir>/brand/`; returns a summary. */
export function syncBrand(repo: string, publicDir: string): string {
	const icons = join(repo, "ui", "src-tauri", "icons")
	const out = join(publicDir, "brand")
	mkdirSync(out, { recursive: true })
	for (const [to, from] of FILES) copyFileSync(join(icons, from), join(out, to))
	return `logo: ${FILES.length} files from the app icon`
}
