/** The version of the packages on npm and crates.io; `js/src/versions.test.ts` keeps it in step with them. */
export const VERSION = "2.0.0-alpha.1"

/**
 * The app has a number of its own. This is the one that is published, so it changes only once the draft of the
 * release is public.
 */
export const APP_NUMBER = "0.1.0"
export const APP_RELEASE = `https://github.com/alligator-is/alligator/releases/tag/app/v${APP_NUMBER}`

/** The files of the release of the app (`release.yml`); the systems are named in `lib/i18n`. */
export type AppFile = { id: "windows" | "deb" | "rpm" | "cmdWindows" | "cmdLinux"; file: string }

export const APP_FILES: AppFile[] = [
	{ id: "windows", file: `Alligator_${APP_NUMBER}_x64-setup.exe` },
	{ id: "deb", file: `Alligator_${APP_NUMBER}_amd64.deb` },
	{ id: "rpm", file: `Alligator-${APP_NUMBER}-1.x86_64.rpm` },
	{ id: "cmdWindows", file: "alligator-x86_64-pc-windows-msvc.exe" },
	{ id: "cmdLinux", file: "alligator-x86_64-unknown-linux-gnu" },
]

export const appFileUrl = (file: string) => APP_RELEASE.replace("/tag/", "/download/") + `/${file}`

/** How to get the command; Cargo takes a pre-release only by its number. */
export const INSTALL_CLI = `cargo install alligator-is-cli@${VERSION}`

/**
 * How to get each part (package names: spec/PLANUNG.md, PUB1); labels and notes are in `lib/i18n`. On
 * npm pre-releases are under `next`: `latest` is the predecessor until 2.0.0.
 */
export type Install = { id: "npm" | "go" | "rust" | "cli"; command: string }

export const INSTALL: Install[] = [
	{ id: "npm", command: "npm install alligator@next" },
	{ id: "go", command: "go get alligator.is/go" },
	{ id: "rust", command: `cargo add alligator-is@${VERSION}` },
	{ id: "cli", command: INSTALL_CLI },
]
