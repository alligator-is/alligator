import type { Metadata } from "next"
import { HelpSearch, type GuideItem } from "@/components/help-search"
import { LangSwitch } from "@/components/lang-switch"
import { fold } from "@/lib/fold"
import { guideTexts, helpText, loadHelp } from "@/lib/help"
import { siteText } from "@/lib/langs"

type Params = { params: Promise<{ lang: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	return loadHelp().langs.map((lang) => ({ lang }))
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
	const { lang } = await params
	const langs = loadHelp().langs
	return {
		title: helpText(lang, "workspace.help"),
		description: siteText(lang, "about"),
		alternates: { languages: Object.fromEntries(langs.map((l) => [l, `/${l}/help/`])) },
	}
}

/** The guides and terms of the app's help in one language. */
export default async function HelpIndex({ params }: Params) {
	const { lang } = await params
	const { langs, guides, terms } = loadHelp()
	const t = (key: string) => helpText(lang, key)
	const items: GuideItem[] = guides.map((g) => ({
		id: g.id,
		title: t(`help.${g.id}.title`),
		intro: t(`help.${g.id}.intro`),
		foldedTitle: fold(t(`help.${g.id}.title`)),
		text: fold(guideTexts(lang, g).join(" ")),
	}))
	return (
		<div lang={lang} className="prose">
			<LangSwitch lang={lang} langs={langs} path="help/" />
			<h1>{t("workspace.help")}</h1>
			<p className="lead">{siteText(lang, "about")}</p>
			<h2>{t("help.guides")}</h2>
			<HelpSearch lang={lang} label={t("help.search")} none={t("help.none")} guides={items} />
			<h2 id="terms">{t("help.terms")}</h2>
			<dl className="features">
				{terms.map((term) => (
					<div key={term} id={`term-${term}`}>
						<dt>{t(`help.term.${term}`)}</dt>
						<dd>{t(`help.term.${term}.text`)}</dd>
					</div>
				))}
			</dl>
		</div>
	)
}
