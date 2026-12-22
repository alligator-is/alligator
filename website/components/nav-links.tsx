"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"

type Item = { id: string; label: string }

/** The part of the address after the language, e.g. `/de/spec/` → `spec/`. */
export function pageOf(path: string): string {
	const full = path.endsWith("/") ? path : `${path}/`
	return full.replace(/^\/[a-z]{2}\//, "").replace(/^\//, "")
}

/** The main navigation; the current section is marked for screen readers and by its frame. */
export function NavLinks({ lang, label, items }: { lang: string; label: string; items: Item[] }) {
	const page = pageOf(usePathname() ?? "/")
	return (
		<nav aria-label={label} className="main-nav">
			<ul className="nav">
				{items.map((item) => (
					<li key={item.id}>
						<Link href={`/${lang}/${item.id}/`} aria-current={page.startsWith(`${item.id}/`) ? "page" : undefined}>
							{item.label}
						</Link>
					</li>
				))}
			</ul>
		</nav>
	)
}
