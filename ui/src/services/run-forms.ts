/**
 * Small pure helpers of the run views (PLANUNG 61, step 5.4), testable without the Rust part.
 */
import type { RunNode } from "../core/identities.ts"

/** Which fields an engine needs: own program (`node`, `go`), modules (`node` only). */
export function engineFields(engine: "rust" | "node" | "go"): { program: boolean, modules: boolean } {
	return { program: engine !== "rust", modules: engine === "node" }
}

/** Name of a node: its folder, else the file. */
export function nodeName(path: string): string {
	const parts = path.split(/[\\/]/).filter(Boolean)
	return parts.length > 1 ? parts[parts.length - 2]! : parts[0] ?? path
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
