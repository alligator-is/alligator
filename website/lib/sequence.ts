/**
 * Sequence sketches of the specification, drawn as HTML and CSS (styles/sequence.css). In
 * `SPEC.md` they stay plain text, so GitHub shows them as they are:
 *
 *   Aufrufer                              Aufgerufener
 *   CALL  [1,5,9,[…]]        ──────────▶
 *                            ◀──────────  ITEM [2,5,…]   (war schon unterwegs, wird verworfen)
 *
 * The first line names the two sides. Each further line is one frame: to the right with the
 * frame before the arrow, to the left with the frame after it, and a note in parentheses at the
 * end, which belongs to the side that receives the frame. Besides the frames of section 6 the
 * handshake messages `HELLO_I` and `HELLO_R` (section 4) count as frames. A line such as
 * `┄┄┄ neue Verbindung ┄┄┄` marks a break between the frames before and after it.
 */

/** One frame of a sketch, or a break between frames. */
type Step = { toRight: boolean; kind: string; rest: string; note?: string } | { break: string }

const RIGHT = /^(\S.*?)\s+─+▶\s*(?:\((.*)\))?$/
const LEFT = /^\s*◀─+\s+(\S.*?)(?:\s+\((.*)\))?$/
const BREAK = /^\s*┄+\s*(.*?)\s*┄+\s*$/
const FRAME = /^([A-Z_]+)\s*(.*)$/
/** Frame kinds (SPEC 6.1) and handshake messages (SPEC 4), each with a colour of its own. */
const KINDS = new Set(["NOTIFY", "CALL", "ITEM", "DONE", "ERROR", "CREDIT", "PAD", "HELLO_I", "HELLO_R"])

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
/** A frame breaks only between its words, never at a hyphen such as in `kem-ct-r`. */
const words = (s: string) => s.split(" ").map((w) => `<span class="seq-word">${escape(w)}</span>`).join(" ")

/** The two sides and the frames of a sketch, or nothing if the text is not one. */
function parse(text: string): { sides: [string, string]; steps: Step[] } | undefined {
	const [head, ...lines] = text.trimEnd().split("\n")
	const sides = head?.trim().split(/\s{2,}/)
	if (sides?.length !== 2 || /[─▶◀│┄]/.test(head!) || !lines.length) return undefined
	const steps: Step[] = []
	for (const line of lines) {
		const pause = BREAK.exec(line)
		if (pause) {
			steps.push({ break: pause[1]! })
			continue
		}
		const right = RIGHT.exec(line)
		const left = right ? undefined : LEFT.exec(line)
		const match = right ?? left
		const frame = match && FRAME.exec(match[1]!.trim())
		if (!frame || !KINDS.has(frame[1]!)) return undefined
		steps.push({ toRight: !!right, kind: frame[1]!, rest: frame[2]!.trim(), note: match[2]?.trim() })
	}
	return { sides: sides as [string, string], steps }
}

/** A sequence sketch as a figure, or nothing if `text` is not one (it then stays a code block). */
export function sequenceHtml(text: string): string | undefined {
	const sketch = parse(text)
	if (!sketch) return undefined
	const [a, b] = sketch.sides.map(escape) as [string, string]
	const rows = sketch.steps.map((step) => {
		if ("break" in step) return `<div></div><div class="seq-lane seq-break"><span>${escape(step.break)}</span></div><div></div>`
		const { toRight, kind, rest, note } = step
		const said = note ? `<span class="seq-note-text">${escape(note)}</span>` : ""
		const frame = `<span class="seq-frame seq-${kind.toLowerCase().replace("_", "-")}"><b>${kind}</b>${rest ? ` ${words(rest)}` : ""}</span>`
		const lane = `<div class="seq-lane ${toRight ? "seq-to-right" : "seq-to-left"}"><span class="visually-hidden">${toRight ? `${a} → ${b}` : `${b} → ${a}`}: </span>${frame}</div>`
		return `<div class="seq-note seq-left">${toRight ? "" : said}</div>${lane}<div class="seq-note seq-right">${toRight ? said : ""}</div>`
	})
	const head = `<div class="seq-side">${a}</div><div class="seq-lane seq-start"></div><div class="seq-side">${b}</div>`
	return `<figure class="seq"><div class="seq-grid">${head}${rows.join("")}<div></div><div class="seq-lane seq-end"></div><div></div></div></figure>\n`
}
