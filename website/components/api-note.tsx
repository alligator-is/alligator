import { Languages } from "lucide-react"
import { dict } from "@/lib/i18n"

/** Outside English: the descriptions come from the code and are English. */
export function ApiNote({ lang }: { lang: string }) {
	const t = dict(lang).api
	if (!t.english) return null
	return (
		<div className="note only-german">
			<p className="note-title">
				<Languages size="1em" aria-hidden />
				{t.english}
			</p>
			<p>{t.englishText}</p>
		</div>
	)
}
