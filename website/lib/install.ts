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

/** The address of a file of a release on GitHub. */
export const fileUrl = (release: string, file: string) => release.replace("/tag/", "/download/") + `/${file}`

/** How to get the command; Cargo takes a pre-release only by its number. */
export const INSTALL_CLI = `cargo install alligator-is-cli@${VERSION}`

/**
 * From the version after `2.0.0-alpha.1` on, each release has the command as a ready-made program under the tag
 * of the version (`release.yml`, spec/PLANUNG.md, FP). The website and `docs/` name it as soon as `VERSION` is
 * a newer one; once that is out, the condition can go.
 */
export const READY_MADE = (VERSION as string) !== "2.0.0-alpha.1"
export const BINSTALL = "https://github.com/cargo-bins/cargo-binstall"
export const BINSTALL_CLI = `cargo binstall alligator-is-cli@${VERSION}`
export const CLI_RELEASE = `https://github.com/alligator-is/alligator/releases/tag/v${VERSION}`

/** The static programs for Linux in that release; the systems are named in `lib/i18n`. */
export type CliFile = { id: "cmdLinuxX64" | "cmdLinuxArm64"; file: string }

export const CLI_FILES: CliFile[] = [
	{ id: "cmdLinuxX64", file: "alligator-x86_64-unknown-linux-musl" },
	{ id: "cmdLinuxArm64", file: "alligator-aarch64-unknown-linux-musl" },
]

/**
 * How to get each part (package names: spec/PLANUNG.md, PUB1); labels and notes are in `lib/i18n`. On
 * npm pre-releases are under `next`: `latest` is the predecessor until 2.0.0.
 */
export type Install = { id: "rust" | "go" | "npm" | "cli"; command: string }

export const INSTALL: Install[] = [
	{ id: "rust", command: `cargo add alligator-is@${VERSION}` },
	{ id: "go", command: "go get alligator.is/go" },
	{ id: "npm", command: "npm install alligator@next" },
	{ id: "cli", command: INSTALL_CLI },
]
