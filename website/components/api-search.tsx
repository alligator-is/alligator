"use client"

import Link from "next/link"
import { useMemo, useState } from "react"
import { words as toWords } from "@/lib/fold"
import { SearchInput } from "./search-input"

/** An entry of a library for the search; `folded` is name and summary, folded. */
export type ApiEntry = { name: string; kind: string; module: string; href: string; summary: string; folded: string; foldedName: string }

/** The words of the search in the reader's language; `{n}` and `{shown}` are numbers. */
export type ApiSearchTexts = { search: string; searchHint: string; none: string; one: string; many: string; more: string }

const SHOWN = 60

function status(t: ApiSearchTexts, count: number): string {
	if (count === 0) return t.none
	if (count === 1) return t.one
	return (count > SHOWN ? t.more : t.many).replace("{n}", String(count)).replace("{shown}", String(SHOWN))
}

/** Search over all entries of a library: every word must occur; names that start with it first. */
export function ApiSearch({ texts, entries }: { texts: ApiSearchTexts; entries: ApiEntry[] }) {
	const [query, setQuery] = useState("")
	const hits = useMemo(() => {
		const words = toWords(query)
		if (words.length === 0) return null
		const found = entries.filter((e) => words.every((w) => e.folded.includes(w)))
		const rank = (e: ApiEntry) => (e.foldedName === words[0] ? 0 : e.foldedName.startsWith(words[0]!) ? 1 : e.foldedName.includes(words[0]!) ? 2 : 3)
		return found.sort((a, b) => rank(a) - rank(b))
	}, [entries, query])
	return (
		<div role="search" aria-label={texts.search} className="api-search">
			<SearchInput label={texts.search} placeholder={texts.searchHint} value={query} onChange={setQuery} />
			<p className="search-status" aria-live="polite">
				{hits === null ? "" : status(texts, hits.length)}
			</p>
			{hits && hits.length > 0 && (
				<ul className="search-hits" lang="en">
					{hits.slice(0, SHOWN).map((h) => (
						<li key={h.href}>
							<Link href={h.href}>
								<span className="hit-title">
									<code>{h.name}</code> <span className="api-kind">{h.kind}</span> <span className="api-in">{h.module}</span>
								</span>
								{h.summary && <span className="hit-text">{h.summary}</span>}
							</Link>
						</li>
					))}
				</ul>
			)}
		</div>
	)
}
