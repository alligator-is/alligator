/**
 * The comments in the code also point into the project's planning (`PLANUNG 3.4`, `(EL9)`,
 * `(VM3–VM5)`, `step 4c.3`), a document that is not on the site. The API reference leaves those
 * references out; the code keeps them. References to the specification (`SPEC 8.7`, a bare
 * `8.10`) stay.
 */

/** An ID of the planning on its own: `EL17`, `VM3–VM5`, `P5–P8`, `VM-F9`, `3b.0`, `step 4c.3`, `phase 2`. */
const PLAN_ID =
	/^(?:[A-Z]{1,3}\d{1,2}[a-z]?(?:\s*[–-]\s*[A-Z]{0,3}\d{1,2}[a-z]?)?|[A-Z]{1,3}-[A-Z]\d{1,2}|\d+[a-z](?:\.\d+[a-z]?)*|\d+ step \S+|step \S+|[Pp]hase \d+)$/

/** A step of the planning inside a longer part: `for the probe of 4b.6b`. */
const PLAN_STEP = /\b\d+[a-z](?:\.\d+[a-z]?)+\b/

/** The parts of a parenthesis that are not about the planning, or none. */
function cleanParens(inner: string): string | undefined {
	const parts = inner.split(/([,;])/)
	const kept: string[] = []
	let plan = false
	for (let i = 0; i < parts.length; i += 2) {
		if (parts[i - 1] === ";") plan = false
		const part = parts[i]!
			.trim()
			.replace(/\s+[A-Z]{1,3}\d{1,2}[a-z]?$/, "")
			.replace(/^[A-Z]{1,3}\d{1,2}[a-z]?:\s*/, "")
		if (/\bPLANUNG\b/.test(part)) plan = true
		else if (/^SPEC\b/.test(part)) plan = false
		if (plan || PLAN_ID.test(part) || PLAN_STEP.test(part)) continue
		if (part) kept.push(part)
	}
	return kept.length ? kept.join(", ") : undefined
}

/** True if the parenthesis names the planning at all. */
function namesPlanning(inner: string): boolean {
	return (
		/\bPLANUNG\b/.test(inner) ||
		inner.split(/[,;]/).some((p) => PLAN_ID.test(p.trim()) || PLAN_STEP.test(p) || /\s[A-Z]{1,3}\d{1,2}[a-z]?$|^[A-Z]{1,3}\d{1,2}[a-z]?:/.test(p.trim()))
	)
}

function cleanText(text: string): string {
	return text
		.replace(/\s?\(([^()]*)\)/g, (whole, inner: string) => {
			if (!namesPlanning(inner)) return whole
			const kept = cleanParens(inner)
			return kept === undefined ? "" : `${/^\s/.test(whole) ? whole[0] : ""}(${kept})`
		})
		// Outside a parenthesis: "Constants of 13.5 and PLANUNG L6.", "The IDs from PLANUNG EL21."
		.replace(/\s+(?:and|from|of|in|see)\s+PLANUNG\s+[A-Za-z0-9.–-]+?(?=[.,;:]?(?:\s|$))/g, "")
		.replace(/ +([.,;:])(?=\s|$)/g, "$1")
}

/** A comment without its references to the planning; code blocks stay as they are. */
export function withoutPlanning(doc: string): string {
	return doc
		.split(/(```[\s\S]*?(?:```|$))/)
		.map((piece, i) => (i % 2 === 1 ? piece : cleanText(piece)))
		.join("")
}

/** A declaration as written: only the comments in it lose their references to the planning. */
export function signatureWithoutPlanning(signature: string): string {
	if (!signature.includes("PLANUNG")) return signature
	// "(4e.6, PLANUNG" at the end of a comment line and "GZ3–GZ6)" at the start of the next one.
	const joined = signature
		.replace(/,\s*(?:\/\/\/?\s*|\*\s*)?PLANUNG\s+[A-Z]{1,4}\d+[a-z]?(?=\))/g, "")
		.replace(/,?\s*PLANUNG(\n\s*(?:\/\/\/?|\*)\s*)[A-Z]{1,3}\d+[a-z]?(?:[–-][A-Z]{1,3}\d+[a-z]?)?/g, "$1")
	return joined
		.split("\n")
		.map((line) => {
			const at = line.search(/\/\/|\/\*|^\s*\*/)
			return at < 0 ? line : line.slice(0, at) + cleanText(line.slice(at))
		})
		.join("\n")
}
