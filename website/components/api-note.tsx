import { Languages } from "lucide-react"
import { dict } from "@/lib/i18n"
import { Fill } from "./fill"

/** Outside English: the descriptions are translations of the English comments, which apply. `path` is the page below `/<lang>/`. */
export function ApiNote({ lang, path }: { lang: string; path: string }) {
	const t = dict(lang).api
	if (!t.translated) return null
	const original = (
		<a href={`/en/${path}`} hrefLang="en">
			{t.original}
		</a>
	)
	return (
		<div className="note lang-note">
			<p className="note-title">
				<Languages size="1em" aria-hidden />
				{t.translated}
			</p>
			<p>
				<Fill text={t.translatedText} values={{ original }} />
			</p>
		</div>
	)
}
