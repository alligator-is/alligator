"use client"

import Link from "next/link"
import { useMemo, useState } from "react"
import { words as toWords } from "@/lib/fold"
import { SearchInput } from "./search-input"

/** A guide in the list: `text` is all its texts, folded, for searching. */
export type GuideItem = { id: string; title: string; intro: string; foldedTitle: string; text: string }

/** `section`: where the guides are below `/<lang>/`, `app` or `cli`. */
type Props = { lang: string; label: string; none: string; guides: GuideItem[]; section?: "app" | "cli" }

/** The guides of a language with a filter, like the help of the app: every word must occur, title hits first. Also for the guides of the command. */
export function HelpSearch({ lang, label, none, guides, section = "app" }: Props) {
	const [query, setQuery] = useState("")
	const shown = useMemo(() => {
		const words = toWords(query)
		if (words.length === 0) return guides
		const hits = guides.filter((g) => words.every((w) => g.text.includes(w)))
		const inTitle = (g: GuideItem) => words.some((w) => g.foldedTitle.includes(w))
		return [...hits.filter(inTitle), ...hits.filter((g) => !inTitle(g))]
	}, [guides, query])
	return (
		<div role="search" aria-label={label}>
			<SearchInput label={label} value={query} onChange={setQuery} />
			{shown.length === 0 ? (
				<p aria-live="polite">{none}</p>
			) : (
				<ul className="tiles">
					{shown.map((g) => (
						<li key={g.id}>
							<Link href={`/${lang}/${section}/${g.id}/`}>
								<span className="tile-title">{g.title}</span>
								<span className="tile-text">{g.intro}</span>
							</Link>
						</li>
					))}
				</ul>
			)}
		</div>
	)
}
