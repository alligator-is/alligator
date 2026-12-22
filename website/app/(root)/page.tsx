import type { Metadata } from "next"
import Link from "next/link"
import { dict, FALLBACK, LANGS } from "@/lib/i18n"
import { LANG_NAMES } from "@/lib/langs"
import { GO_IMPORT } from "@/lib/site"

/** The Go vanity import is also served here, so `go get alligator.is/go` can check the root. */
export const metadata: Metadata = {
	title: { absolute: dict(FALLBACK).home.title },
	description: dict(FALLBACK).home.description,
	alternates: {
		canonical: "/",
		languages: { ...Object.fromEntries(LANGS.map((l) => [l, `/${l}/`])), "x-default": "/" },
	},
	other: { "go-import": GO_IMPORT },
}

/** Sends the browser to the first of its languages that the site has; without script, the list below. */
const PICK = `(function(){var s=${JSON.stringify(LANGS)},l=navigator.languages||[navigator.language||""];for(var i=0;i<l.length;i++){var c=String(l[i]).slice(0,2).toLowerCase();if(s.indexOf(c)>=0){location.replace("/"+c+"/"+location.hash);return}}location.replace("/${FALLBACK}/"+location.hash)})()`

/** The start address: picks the language of the browser, or lets the reader choose. */
export default function PickLanguage() {
	return (
		<>
			<script dangerouslySetInnerHTML={{ __html: PICK }} />
			<h1>Alligator</h1>
			<ul className="tiles">
				{LANGS.map((lang) => (
					<li key={lang} lang={lang}>
						<Link href={`/${lang}/`} hrefLang={lang}>
							<span className="tile-title">{LANG_NAMES[lang]}</span>
							<span className="tile-text">{dict(lang).home.h1}</span>
						</Link>
					</li>
				))}
			</ul>
		</>
	)
}
