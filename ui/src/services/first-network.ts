/**
 * Pure parts of the wizard "First network" (PLANUNG 61, step 5.7): where the files go and a fresh app key.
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

/** A fresh app key: 16 random bytes as hex. Nodes of one network share it (SPEC 11). */
export function randomAppKey(random: (b: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
	return [...random(new Uint8Array(new ArrayBuffer(16)))].map((x) => x.toString(16).padStart(2, "0")).join("")
}
