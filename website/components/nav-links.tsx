"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { NAV } from "@/lib/site"

/** The main navigation; the current section is marked for screen readers and by its frame. */
export function NavLinks() {
	const raw = usePathname() ?? "/"
	const path = raw.endsWith("/") ? raw : `${raw}/`
	return (
		<nav aria-label="Main">
			<ul className="nav">
				{NAV.map((item) => (
					<li key={item.href}>
						<Link href={item.href} aria-current={item.match.test(path) ? "page" : undefined}>
							{item.label}
						</Link>
					</li>
				))}
			</ul>
		</nav>
	)
}
