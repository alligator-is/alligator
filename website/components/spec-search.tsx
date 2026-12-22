"use client"

import { useEffect, useRef, useState } from "react"
import { fold, words as toWords } from "@/lib/fold"
import { SearchInput } from "./search-input"

/** The words of the search in the reader's language; `{n}` and `{shown}` are numbers. */
export type SpecSearchTexts = { search: string; searchHint: string; none: string; one: string; many: string; more: string }

/** A section of the rendered specification, read from the page (`[data-spec-section]`). */
type Entry = { id: string; title: string; text: string; folded: string; foldedTitle: string; el: HTMLElement }
type Hit = { id: string; title: string; snippet: string }

const SHOWN = 60
const MAX_MARKS = 2000
const HIGHLIGHT = "spec-search"

function collect(): Entry[] {
	return Array.from(document.querySelectorAll<HTMLElement>("[data-spec-section]")).map((el) => {
		const text = (el.textContent ?? "").replace(/\s+/g, " ")
		const title = el.dataset.title ?? ""
		return { id: el.dataset.specSection ?? "", title, text, folded: fold(text), foldedTitle: fold(title), el }
	})
}

/** Some text around the first place where `word` occurs in the body, cut at spaces. */
function snippet(e: Entry, word: string): string {
	const at = Math.max(0, e.folded.indexOf(word, e.title.length))
	const from = e.text.indexOf(" ", Math.max(0, at - 50))
	const start = from < 0 || from > at ? Math.max(0, at - 50) : from + 1
	const to = e.text.lastIndexOf(" ", at + word.length + 70)
	const end = to > at + word.length ? to : Math.min(e.text.length, at + word.length + 70)
	return `${start > 0 ? "…" : ""}${e.text.slice(start, end).trim()}${end < e.text.length ? "…" : ""}`
}

/** Marks the words in the matching sections (CSS Custom Highlight API, where the browser has it). */
function mark(entries: Entry[], words: string[]) {
	if (typeof CSS === "undefined" || !("highlights" in CSS)) return
	CSS.highlights.delete(HIGHLIGHT)
	if (words.length === 0) return
	const ranges: Range[] = []
	for (const e of entries) {
		const walker = document.createTreeWalker(e.el, NodeFilter.SHOW_TEXT)
		for (let node = walker.nextNode(); node && ranges.length < MAX_MARKS; node = walker.nextNode()) {
			const data = node.nodeValue ?? ""
			const folded = fold(data)
			if (folded.length !== data.length) continue
			for (const w of words) {
				for (let i = folded.indexOf(w); i >= 0 && ranges.length < MAX_MARKS; i = folded.indexOf(w, i + w.length)) {
					const r = new Range()
					r.setStart(node, i)
					r.setEnd(node, i + w.length)
					ranges.push(r)
				}
			}
		}
	}
	CSS.highlights.set(HIGHLIGHT, new Highlight(...ranges))
}

/** The line under the field: how many sections were found. */
function status(t: SpecSearchTexts, hits: Hit[] | null): string {
	if (hits === null) return ""
	if (hits.length === 0) return t.none
	if (hits.length === 1) return t.one
	const text = hits.length > SHOWN ? t.more : t.many
	return text.replace("{n}", String(hits.length)).replace("{shown}", String(SHOWN))
}

/** Search in the specification on the page: every word must occur in a section; title hits first. */
export function SpecSearch({ texts }: { texts: SpecSearchTexts }) {
	const [query, setQuery] = useState("")
	const [hits, setHits] = useState<Hit[] | null>(null)
	const index = useRef<Entry[] | null>(null)

	useEffect(() => {
		const timer = setTimeout(() => {
			const words = toWords(query)
			index.current ??= collect()
			if (words.length === 0) {
				setHits(null)
				mark([], [])
				return
			}
			const found = index.current.filter((e) => words.every((w) => e.folded.includes(w)))
			const inTitle = (e: Entry) => words.some((w) => e.foldedTitle.includes(w))
			const ordered = [...found.filter(inTitle), ...found.filter((e) => !inTitle(e))]
			setHits(ordered.map((e) => ({ id: e.id, title: e.title, snippet: snippet(e, words[0]!) })))
			mark(ordered, words)
		}, 150)
		return () => clearTimeout(timer)
	}, [query])

	const go = () => {
		if (hits?.[0]) location.hash = hits[0].id
	}

	return (
		<div role="search" aria-label={texts.search}>
			<SearchInput label={texts.search} placeholder={texts.searchHint} value={query} onChange={setQuery} onEnter={go} />
			<p className="search-status" aria-live="polite">
				{status(texts, hits)}
			</p>
			{hits && hits.length > 0 && (
				<ul className="search-hits" lang="de">
					{hits.slice(0, SHOWN).map((h) => (
						<li key={h.id}>
							<a href={`#${h.id}`}>
								<span className="hit-title">{h.title}</span>
								<span className="hit-text">{h.snippet}</span>
							</a>
						</li>
					))}
				</ul>
			)}
		</div>
	)
}
