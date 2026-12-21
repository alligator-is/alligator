/**
 * Finding entries of the command palette (Ctrl+K, PLANUNG 61, step 5.7): every word of the query must
 * occur in the label (case and accents ignored); labels that start with the query come first.
 */

/** Text for comparing: lower case, without accents. */
export function fold(text: string): string {
	return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
}

/** Score of `label` for `query`: undefined if it does not match, smaller is better. */
export function score(label: string, query: string): number | undefined {
	const l = fold(label)
	const words = fold(query).split(/\s+/).filter(Boolean)
	if (words.length === 0) return 0
	let total = 0
	for (const w of words) {
		const i = l.indexOf(w)
		if (i < 0) return undefined
		// a word start is better than the middle of a word
		total += i === 0 ? 0 : /[\s:.\-/]/.test(l[i - 1] ?? "") ? 1 : 2
	}
	return total
}

/** The entries matching `query`, best first (stable for equal scores). */
export function findEntries<T extends { label: string }>(entries: T[], query: string, max = 50): T[] {
	return entries
		.map((e, i) => ({ e, i, s: score(e.label, query) }))
		.filter((x): x is { e: T, i: number, s: number } => x.s !== undefined)
		.sort((a, b) => a.s - b.s || a.i - b.i)
		.slice(0, max)
		.map((x) => x.e)
}
