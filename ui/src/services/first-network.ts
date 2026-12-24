/**
 * Pure parts of the wizard "First network" (PLANUNG 61, step 5.7): where the files go.
 */

/** Joins a folder and a name with the folder's own separator. */
export function joinPath(dir: string, name: string): string {
	const d = dir.trim().replace(/[\\/]+$/, "")
	const sep = d.includes("\\") || /^[a-zA-Z]:/.test(d) ? "\\" : "/"
	return d + sep + name
}

/** The files of a first network in `dir`: the root file, the node's folder and where it listens (only this computer). */
export function firstNetworkPlan(dir: string, profile: "pq" | "classic") {
	return {
		root: joinPath(dir, profile === "pq" ? "root-pq.root" : "root-classic.root"),
		node: joinPath(dir, "knoten-1"),
		listen: ["/ip4/127.0.0.1/tcp/4100"],
	}
}
