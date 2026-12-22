import { docHtml } from "@/lib/api"
import { apiText } from "@/lib/api-i18n"
import { dict } from "@/lib/i18n"

/** A comment of the API reference in `lang`, or in English with a label where it is not translated (yet). */
export function ApiDoc({ doc, lang }: { doc: string; lang: string }) {
	if (!doc.trim()) return null
	const shown = apiText(doc, lang)
	const label = dict(lang).api.untranslated
	return (
		<>
			{!shown.translated && label ? <p className="api-untranslated">{label}</p> : null}
			<div className="prose api-doc" lang={shown.lang} dangerouslySetInnerHTML={{ __html: docHtml(shown.text, lang) }} />
		</>
	)
}
