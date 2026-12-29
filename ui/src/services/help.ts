/**
 * The guides of the help workspace: which steps each has and where a step leads; the texts are in
 * `texts.ts` under `help.<id>.*` (title, intro, 1…n, tip) and `help.term.<id>`.
 */

/** A workspace a step can lead to. */
export type HelpTarget = "overview" | "network" | "access" | "log"

export type Guide = {
	id: string
	/** Per step (1…n) the workspace it leads to, if any. */
	steps: (HelpTarget | undefined)[]
	related: string[]
}

export const GUIDES: Guide[] = [
	{ id: "start", steps: ["overview", undefined, undefined, undefined, undefined], related: ["invite", "groups"] },
	{ id: "invite", steps: ["access", undefined, undefined, undefined, undefined, "access"], related: ["device", "connect", "groups", "revoke"] },
	{ id: "device", steps: ["access", undefined, "overview"], related: ["invite", "connect"] },
	{ id: "connect", steps: ["overview", undefined, undefined, undefined], related: ["invite", "device"] },
	{ id: "manual", steps: [undefined, "access", undefined, undefined, undefined, undefined, "network"], related: ["invite", "groups", "check", "revoke"] },
	{ id: "address", steps: ["network", undefined], related: ["invite", "connect"] },
	{ id: "groups", steps: ["access", undefined, undefined, undefined, undefined], related: ["invite", "check"] },
	{ id: "check", steps: ["access", undefined, undefined, undefined], related: ["revoke", "groups"] },
	{ id: "revoke", steps: ["access", undefined, undefined, undefined, undefined], related: ["invite", "check"] },
	{ id: "partner", steps: [undefined, "access", undefined, undefined, undefined], related: ["groups", "revoke"] },
	{ id: "load", steps: ["overview", undefined, undefined, undefined], related: ["try", "log"] },
	{ id: "own", steps: [undefined, undefined, "network", undefined], related: ["try", "groups", "load"] },
	{ id: "try", steps: ["network", undefined, undefined], related: ["own", "check", "log"] },
	{ id: "log", steps: ["log", undefined, undefined], related: ["try", "load"] },
]

export const TERMS = ["node", "root", "token", "group", "peer", "appKey", "address", "invitation", "profile", "mainline"]

/** The key of the glossary in the list of guides. */
export const TERMS_ID = "terms"

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")

/** The guides whose texts contain every word of `query` (case and accents ignored), title hits first. */
export function findGuides(guides: Guide[], query: string, text: (key: string) => string): Guide[] {
	const words = fold(query).split(/\s+/).filter(Boolean)
	if (words.length === 0) return guides
	const all = (g: Guide) => fold([
		text(`help.${g.id}.title`), text(`help.${g.id}.intro`), text(`help.${g.id}.tip`), ...g.steps.map((_, i) => text(`help.${g.id}.${i + 1}`)),
	].join(" "))
	const hits = guides.filter((g) => words.every((w) => all(g).includes(w)))
	const inTitle = (g: Guide) => words.some((w) => fold(text(`help.${g.id}.title`)).includes(w))
	return [...hits.filter(inTitle), ...hits.filter((g) => !inTitle(g))]
}
