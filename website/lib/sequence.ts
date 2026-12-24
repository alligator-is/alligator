/**
 * Sequence sketches of the specification, drawn as HTML and CSS (styles/sequence.css). In
 * `SPEC.md` they stay plain text, so GitHub shows them as they are. There are two forms.
 *
 * Two sides, one frame per line, to the right with the frame before the arrow, to the left with
 * the frame after it:
 *
 *   Aufrufer                              Aufgerufener
 *   CALL  [1,5,9,[…]]        ──────────▶
 *                            ◀──────────  ITEM [2,5,…]   (war schon unterwegs, wird verworfen)
 *
 * Two to four sides with their lifelines `│` in every line and the arrows between them. A line
 * may hold an arrow in each lane; an arrow over a missing lifeline passes that side, and
 * `◀═══ … ═══▶` is a connection in both directions:
 *
 *   A                       Relay                       B
 *   │── CALL connect [B] ──▶│                           │
 *   │                       │── ITEM [7, A] ───────────▶│  (Wunsch von A)
 *   │◀════════ innere Verbindung, Ende-zu-Ende ════════▶│
 *
 * The first line names the sides. A note in parentheses at the end of a line belongs to the side
 * that receives the last frame of the line. Besides the frames of section 6 the handshake
 * messages `HELLO_I` and `HELLO_R` (section 4) count as frames; other labels stay plain text. A
 * line such as `┄┄┄ neue Verbindung ┄┄┄` marks a break between the lines before and after it.
 */

/** A frame or connection from one side to another (indexes into the sides). */
export type Arrow = { from: number; to: number; both: boolean; label: string }
/** One line of a sketch: its arrows and note, or a break. */
export type Row = { arrows: Arrow[]; note?: string } | { break: string }
export type Sketch = { sides: string[]; rows: Row[] }

const RIGHT = /^(\S.*?)\s+─+▶\s*(?:\((.*)\))?$/
const LEFT = /^\s*◀─+\s+(\S.*?)(?:\s+\((.*)\))?$/
const BREAK = /^\s*┄+\s*(.*?)\s*┄+\s*$/
const LANE = /^\s*(◀?)[─═]+\s*(\S.*?)\s*[─═]+(▶?)\s*$/
const NOTE = /^\((.*)\)$/
const FRAME = /^([A-Z_]+)\s*(.*)$/
/** Frame kinds (SPEC 6.1) and handshake messages (SPEC 4), each with a colour of its own. */
const KINDS = new Set(["NOTIFY", "CALL", "ITEM", "DONE", "ERROR", "CREDIT", "PAD", "HELLO_I", "HELLO_R"])
const LIFELINE = "│"

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
/** A frame breaks between its words, inside one only if it is longer than the line. */
const words = (s: string) => s.split(" ").map((w) => `<span class="seq-word">${escape(w)}</span>`).join(" ")
const isFrame = (label: string) => KINDS.has(FRAME.exec(label)?.[1] ?? "")
const span = (lanes: number) => (lanes > 1 ? ` style="grid-column:span ${lanes}"` : "")

/** The names in the first line, two up to `most`, or nothing. */
function sidesOf(head: string | undefined, most: number): string[] | undefined {
	const sides = head?.trim().split(/\s{2,}/)
	if (!sides || sides.length < 2 || sides.length > most || /[─═▶◀│┄]/.test(head!)) return undefined
	return sides
}

/** A sketch with two sides and one frame per line, or nothing if the text is not one. */
function parsePair(text: string): Sketch | undefined {
	const [head, ...lines] = text.trimEnd().split("\n")
	const sides = sidesOf(head, 2)
	if (!sides || !lines.length) return undefined
	const rows: Row[] = []
	for (const line of lines) {
		const pause = BREAK.exec(line)
		if (pause) {
			rows.push({ break: pause[1]! })
			continue
		}
		const right = RIGHT.exec(line)
		const match = right ?? LEFT.exec(line)
		const label = match?.[1]!.trim()
		if (!label || !isFrame(label)) return undefined
		rows.push({ arrows: [{ from: right ? 0 : 1, to: right ? 1 : 0, both: false, label }], note: match![2]?.trim() })
	}
	return { sides, rows }
}

/** A sketch with lifelines in every line, or nothing if the text is not one. */
function parseLifelines(text: string): Sketch | undefined {
	const [head, ...lines] = text.trimEnd().split("\n")
	const sides = sidesOf(head, 4)
	if (!sides || !lines.length) return undefined
	const marks = lines.map((line) => [...line].flatMap((c, i) => (c === LIFELINE ? [i] : [])))
	const columns = [...new Set(marks.flat())].sort((a, b) => a - b)
	if (columns.length !== sides.length) return undefined
	const rows: Row[] = []
	for (const [n, line] of lines.entries()) {
		const pause = BREAK.exec(line)
		if (pause) {
			rows.push({ break: pause[1]! })
			continue
		}
		const chars = [...line]
		const at = marks[n]!
		if (!at.length || chars.slice(0, at[0]).join("").trim()) return undefined
		const arrows: Arrow[] = []
		for (let k = 0; k + 1 < at.length; k++) {
			const lane = chars.slice(at[k]! + 1, at[k + 1]).join("")
			if (!lane.trim()) continue
			const m = LANE.exec(lane)
			if (!m || (!m[1] && !m[3])) return undefined
			const [a, b] = [columns.indexOf(at[k]!), columns.indexOf(at[k + 1]!)]
			const both = !!m[1] && !!m[3]
			const leftward = !!m[1] && !both
			arrows.push({ from: leftward ? b : a, to: leftward ? a : b, both, label: m[2]! })
		}
		const tail = chars.slice(at.at(-1)! + 1).join("").trim()
		const note = tail ? NOTE.exec(tail)?.[1] : undefined
		if (!arrows.length || (tail && note === undefined)) return undefined
		rows.push({ arrows, note })
	}
	return { sides, rows }
}

/** The pill of a frame, its kind in colour; another label stays plain text. */
function pill(label: string): string {
	const frame = FRAME.exec(label)
	if (!frame || !KINDS.has(frame[1]!)) return `<span class="seq-frame seq-plain">${words(label)}</span>`
	const kind = frame[1]!
	const rest = frame[2]!
	return `<span class="seq-frame seq-${kind.toLowerCase().replace("_", "-")}"><b>${kind}</b>${rest ? ` ${words(rest)}` : ""}</span>`
}

/** Dotted lifelines of the sides that a cell over `lanes` lanes passes. */
const between = (lanes: number) =>
	Array.from({ length: lanes - 1 }, (_, i) => `<span class="seq-mid" style="left:${(((i + 1) / lanes) * 100).toFixed(3)}%"></span>`).join("")

/** One arrow as a lane cell, over as many lanes as it passes. */
function arrowHtml({ from, to, both, label }: Arrow, sides: string[], caption: string): string {
	const [lo, hi] = [Math.min(from, to), Math.max(from, to)]
	const way = both ? "seq-both" : from < to ? "seq-to-right" : "seq-to-left"
	const said = both ? `${sides[lo]} ↔ ${sides[hi]}` : `${sides[from]} → ${sides[to]}`
	const tip = both ? `<span class="seq-tip"></span>` : ""
	return `<div class="seq-lane ${way}"${span(hi - lo)}>${tip}${between(hi - lo)}<span class="visually-hidden">${escape(said)}: </span>${pill(label)}${caption}</div>`
}

/** The cells of one row: a column for notes, one per lane, a column for notes. */
function rowHtml(row: Row, sides: string[]): string {
	const lanes = sides.length - 1
	if ("break" in row) return `<div></div><div class="seq-lane seq-break"${span(lanes)}>${between(lanes)}<span>${escape(row.break)}</span></div><div></div>`
	const last = row.arrows.at(-1)!
	// The note stands beside the receiving side, away from the arrow that reaches it.
	const fromLeft = last.both || last.from < last.to
	const noteAt = fromLeft ? last.to + 1 : last.to
	const note = row.note ? `<span class="seq-note-text">${escape(row.note)}</span>` : ""
	const cells: (string | undefined)[] = Array.from({ length: lanes + 2 }, () => "")
	const taken = new Set<number>()
	for (const arrow of row.arrows) {
		const [lo, hi] = [Math.min(arrow.from, arrow.to), Math.max(arrow.from, arrow.to)]
		const caption = note && noteAt > lo && noteAt <= hi ? `<span class="seq-caption">${escape(row.note!)}</span>` : ""
		cells[lo + 1] = arrowHtml(arrow, sides, caption)
		for (let c = lo + 1; c <= hi; c++) taken.add(c)
		for (let c = lo + 2; c <= hi; c++) cells[c] = undefined
	}
	return cells
		.map((cell, c) => {
			if (cell === undefined || taken.has(c)) return cell ?? ""
			const text = c === noteAt ? note : ""
			if (c === 0) return `<div class="seq-note seq-left">${text}</div>`
			if (c === lanes + 1) return `<div class="seq-note seq-right">${text}</div>`
			return `<div class="seq-lane seq-idle seq-note ${fromLeft ? "seq-right" : "seq-left"}">${text}</div>`
		})
		.join("")
}

/** A sequence sketch as a figure, or nothing if `text` is not one (it then stays a code block). */
export function sequenceHtml(text: string): string | undefined {
	const sketch = parsePair(text) ?? parseLifelines(text)
	return sketch && sketchHtml(sketch)
}

/** A sketch given as data, e.g. the one of a tutorial, as a figure. */
export function sketchHtml({ sides, rows }: Sketch): string {
	const lanes = sides.length - 1
	// A side between two others stands on its lifeline, the right edge of the lane before it.
	const inner = (k: number) => (k + 1 < lanes ? `<div class="seq-side seq-inner">${escape(sides[k + 1]!)}</div>` : "")
	const start = Array.from({ length: lanes }, (_, k) => `<div class="seq-lane seq-start">${inner(k)}</div>`).join("")
	const head = `<div class="seq-side">${escape(sides[0]!)}</div>${start}<div class="seq-side">${escape(sides.at(-1)!)}</div>`
	const end = `<div></div>${`<div class="seq-lane seq-end"></div>`.repeat(lanes)}<div></div>`
	const wide = lanes > 1 ? " seq-wide" : ""
	return `<figure class="seq${wide}"><div class="seq-grid" style="--lanes:${lanes}">${head}${rows.map((row) => rowHtml(row, sides)).join("")}${end}</div></figure>\n`
}
