import Link from "next/link"
import { LANG_NAMES, siteText } from "@/lib/langs"

/** Links to the same page in the other languages; `path` is the page below `/<lang>/`. */
export function LangSwitch({ lang, langs, path }: { lang: string; langs: string[]; path: string }) {
	return (
		<nav aria-label={siteText(lang, "language")}>
			<ul className="langs">
				{langs.map((l) => (
					<li key={l}>
						{l === lang ? (
							<span aria-current="page" lang={l}>
								{LANG_NAMES[l] ?? l}
							</span>
						) : (
							<Link href={`/${l}/${path}`} lang={l} hrefLang={l}>
								{LANG_NAMES[l] ?? l}
							</Link>
						)}
					</li>
				))}
			</ul>
		</nav>
	)
}
