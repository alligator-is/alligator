/** How to get each part once it is published (package names: spec/PLANUNG.md, PUB1); labels and notes are in `lib/i18n`. */
export type Install = { id: "npm" | "go" | "rust" | "cli"; command: string }

export const INSTALL: Install[] = [
	{ id: "npm", command: "npm install alligator" },
	{ id: "go", command: "go get alligator.is/go" },
	{ id: "rust", command: "cargo add alligator-is" },
	{ id: "cli", command: "cargo install alligator-is-cli" },
]
