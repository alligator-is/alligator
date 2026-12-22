/** How to get each part once it is published (SPEC appendix D, 0.97 → 0.98: package names). */
export type Install = { id: string; label: string; command: string; note: string }

export const INSTALL: Install[] = [
	{ id: "npm", label: "TypeScript (npm)", command: "npm install alligator", note: "Node.js 24.12 or newer; also runs in browsers over WebSocket." },
	{ id: "go", label: "Go", command: "go get alligator.is/go", note: "Package name alligator." },
	{ id: "rust", label: "Rust (crates.io)", command: "cargo add alligator-is", note: "In code: use alligator::*;" },
	{ id: "cli", label: "Command alligator", command: "cargo install alligator-is-cli", note: "Starts and manages nodes, issues roots, tokens and tickets." },
]
