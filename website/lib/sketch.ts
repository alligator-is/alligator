import type { Example } from "./examples"
import type { Row, Sketch } from "./sequence"

/** The sketch of a tutorial: its arrows from `lib/examples.ts`, sides and notes in the reader's language. */
export function sketchOf(e: Example, { sides, notes }: { sides: string[]; notes: string[] }, where: string): Sketch {
	const most = Math.max(...e.sketch.flatMap((l) => (l === "break" ? [] : [l[0], l[1]])))
	if (notes.length !== e.sketch.length || sides.length !== most + 1) {
		throw new Error(`${where}: ${sides.length} sides and ${notes.length} notes for ${most + 1} sides and ${e.sketch.length} lines`)
	}
	const rows = e.sketch.map((l, i): Row => {
		if (l === "break") return { break: notes[i]! }
		const [from, to, label, both] = l
		return { arrows: [{ from, to, label, both: both === "both" }], note: notes[i] || undefined }
	})
	return { sides, rows }
}

/** A sketch as plain text with lifelines, the form `lib/sequence.ts` reads in `SPEC.md`. */
export function sketchText({ sides, rows }: Sketch): string {
	const arrows = rows.flatMap((r) => ("break" in r ? [] : r.arrows))
	/** Free columns between the lifelines of two sides. */
	const room = (from: number, to: number) => widths.slice(from, to).reduce((a, b) => a + b, to - from - 1)
	const widths = sides.slice(0, -1).map((s) => s.length + 1)
	for (const { from, to, label } of [...arrows].sort((a, b) => Math.abs(a.to - a.from) - Math.abs(b.to - b.from))) {
		const [lo, hi] = [Math.min(from, to), Math.max(from, to)]
		widths[hi - 1]! += Math.max(0, label.length + 8 - room(lo, hi))
	}
	const line = (row: Row): string => {
		if ("break" in row) return `┄┄┄ ${row.break} ┄┄┄`
		let text = "│"
		for (let side = 0; side < sides.length - 1; ) {
			const arrow = row.arrows.find((a) => Math.min(a.from, a.to) === side)
			const next = arrow ? Math.max(arrow.from, arrow.to) : side + 1
			const free = room(side, next)
			if (!arrow) text += " ".repeat(free)
			else if (arrow.both) text += `◀═ ${arrow.label} `.padEnd(free - 1, "═") + "▶"
			else if (arrow.from < arrow.to) text += `── ${arrow.label} `.padEnd(free - 1, "─") + "▶"
			else text += `◀── ${arrow.label} `.padEnd(free, "─")
			text += "│"
			side = next
		}
		return row.note ? `${text}  (${row.note})` : text
	}
	const names = sides.map((s, i) => (i < widths.length ? s.padEnd(widths[i]! + 1) : s)).join("")
	return [names, ...rows.map(line)].join("\n")
}
