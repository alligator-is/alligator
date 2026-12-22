/** A heading text as anchor id, like GitHub does: lower case, punctuation removed, spaces as `-`. */
export function slug(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
		.replace(/\s/g, "-")
}

/** Gives each id once: the second `a` becomes `a-1`, like GitHub. */
export function createSlugger(): (text: string) => string {
	const seen = new Map<string, number>()
	return (text) => {
		const id = slug(text) || "section"
		const n = seen.get(id)
		seen.set(id, (n ?? -1) + 1)
		return n === undefined ? id : `${id}-${n + 1}`
	}
}
