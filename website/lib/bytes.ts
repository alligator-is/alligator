/**
 * Byte layouts of the specification, drawn as bars (styles/bytes.css). In `SPEC.md` they stay
 * plain text, one row per line, the label first, then the parts with their size in bytes:
 *
 *   Peer-ID classic (34 Byte) | 0xED 0x01: 2 | Ed25519-Public-Key: 32
 *
 * Every bar of a block uses the same scale, so rows can be compared. Parts with the same name
 * before a value in parentheses, such as "Typ (1)" and "Typ (3)", get the same colour. Below each
 * bar the parts are named once more, because a part of one or two bytes is too narrow for its
 * name; parts that repeat one after the other are named once, with their count.
 */

type Part = { name: string; size: number }
type Row = { label: string; parts: Part[] }

const CELL = /^(.+):\s*(\d+)$/
/** Colours of the parts, in order (styles/bytes.css). */
const TONES = 6

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const total = (row: Row) => row.parts.reduce((sum, p) => sum + p.size, 0)
const role = (name: string) => name.replace(/\s*\([^)]*\)$/, "")

/** The rows of a layout, or nothing if the text is not one. */
function parse(text: string): Row[] | undefined {
	const rows: Row[] = []
	for (const line of text.trimEnd().split("\n")) {
		const [label, ...cells] = line.split(" | ").map((s) => s.trim())
		if (!label || !cells.length) return undefined
		const parts: Part[] = []
		for (const cell of cells) {
			const m = CELL.exec(cell)
			if (!m || Number(m[2]) <= 0) return undefined
			parts.push({ name: m[1]!.trim(), size: Number(m[2]) })
		}
		rows.push({ label, parts })
	}
	return rows.length ? rows : undefined
}

/** A byte layout as a figure, or nothing if `text` is not one (it then stays a code block). */
export function bytesHtml(text: string): string | undefined {
	const rows = parse(text)
	if (!rows) return undefined
	const max = Math.max(...rows.map(total))
	const roles = [...new Set(rows.flatMap((row) => row.parts.map((p) => role(p.name))))]
	const html = rows.map((row) => {
		const width = Math.max(1, (total(row) / max) * 100).toFixed(2)
		const parts = row.parts.map((p) => ({ ...p, tone: `bytes-tone-${roles.indexOf(role(p.name)) % TONES}` }))
		const bar = parts
			.map((p) => `<span class="bytes-part ${p.tone}" style="flex-grow:${p.size}" title="${escape(p.name)}: ${p.size}"></span>`)
			.join("")
		const named: { part: (typeof parts)[number]; count: number }[] = []
		for (const part of parts) {
			const last = named.at(-1)
			if (last && last.part.name === part.name && last.part.size === part.size) last.count++
			else named.push({ part, count: 1 })
		}
		const legend = named
			.map(({ part: p, count }) => `<li><span class="bytes-swatch ${p.tone}" aria-hidden="true"></span>${count > 1 ? `${count} × ` : ""}${escape(p.name)} <b>${p.size}</b></li>`)
			.join("")
		return `<div class="bytes-row"><div class="bytes-label">${escape(row.label)}</div><div class="bytes-bar" style="width:${width}%" aria-hidden="true">${bar}</div><ul class="bytes-legend">${legend}</ul></div>`
	})
	return `<figure class="bytes">${html.join("")}</figure>\n`
}
