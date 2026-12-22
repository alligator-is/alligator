"use client"

import { Check, ChevronDown, Languages } from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { useEffect, useRef } from "react"
import { pageOf } from "./nav-links"

type Props = {
	lang: string
	label: string
	langs: { code: string; name: string }[]
	/** `home` on pages that exist in no language (404): the menu leads to the start pages. */
	links?: "page" | "home"
}

/** The same page in the other languages; on pages outside the languages, their start pages. */
export function LangMenu({ lang, label, langs, links = "page" }: Props) {
	const path = usePathname() ?? "/"
	const inLang = links === "page" && /^\/[a-z]{2}(\/|$)/.test(path)
	const page = inLang ? pageOf(path) : ""
	const menu = useRef<HTMLDetailsElement>(null)
	const current = langs.find((l) => l.code === lang)

	useEffect(() => {
		const el = menu.current
		if (!el) return
		el.open = false
		const close = (e: Event) => {
			if (el.open && !el.contains(e.target as Node)) el.open = false
		}
		const escape = (e: KeyboardEvent) => {
			if (e.key === "Escape" && el.open) {
				el.open = false
				el.querySelector("summary")?.focus()
			}
		}
		document.addEventListener("click", close)
		document.addEventListener("keydown", escape)
		return () => {
			document.removeEventListener("click", close)
			document.removeEventListener("keydown", escape)
		}
	}, [path])

	return (
		<details className="lang-menu" ref={menu}>
			<summary>
				<Languages size="1.1em" aria-hidden />
				<span aria-hidden>{lang.toUpperCase()}</span>
				<span className="visually-hidden">
					{label}: {current?.name ?? lang}
				</span>
				<ChevronDown size="0.9em" aria-hidden className="chevron" />
			</summary>
			<nav aria-label={label}>
				<ul>
					{langs.map((l) => (
						<li key={l.code}>
							<Link
								href={`/${l.code}/${page}`}
								lang={l.code}
								hrefLang={l.code}
								aria-current={inLang && l.code === lang ? "page" : undefined}
							>
								{l.name}
								{l.code === lang && <Check size="1em" aria-hidden />}
							</Link>
						</li>
					))}
				</ul>
			</nav>
		</details>
	)
}
