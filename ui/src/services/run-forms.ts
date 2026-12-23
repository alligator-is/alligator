/**
 * Small pure helpers of the run views (PLANUNG 61, step 5.4), testable without the Rust part.
 */
import type { RunNode } from "../core/identities.ts"

/** Whether an engine can run an own program (`node`, `go`); `rust` runs in the app. */
export function takesProgram(engine: "rust" | "node" | "go"): boolean {
	return engine !== "rust"
}

/** Name of a node: its folder, else the file. For `kamera/node/node.json` (`alligator new service`) the service. */
export function nodeName(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean)
	const dir = parts.at(-2)
	const above = parts.at(-3)
	return (dir === "node" && above && !above.endsWith(":") ? above : dir) ?? parts[0] ?? path
}

/** Colour of a state badge. */
export function stateIntent(state: RunNode["state"]): "success" | "warning" | "danger" | "informative" {
	switch (state) {
		case "running": return "success"
		case "starting": return "warning"
		case "failed": return "danger"
		default: return "informative"
	}
}
