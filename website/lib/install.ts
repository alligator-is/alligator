/** The version of the packages on npm and crates.io; `js/src/versions.test.ts` keeps it in step with them. */
export const VERSION = "2.0.0-alpha.1"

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
