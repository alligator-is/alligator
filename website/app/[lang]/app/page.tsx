import type { Metadata } from "next"
import Link from "next/link"
import { Fill } from "@/components/fill"
import { HelpSearch, type GuideItem } from "@/components/help-search"
import { fold } from "@/lib/fold"
import { guideTexts, helpText, loadHelp } from "@/lib/help"
import { alternates, dict } from "@/lib/i18n"
import { siteText } from "@/lib/langs"

type Params = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Params): Promise<Metadata> {
	const { lang } = await params
	return {
		title: dict(lang).app.title,
		description: siteText(lang, "about"),
		alternates: alternates(lang, "app/"),
	}
}

/** The desktop app: where to get it, and the guides and terms of its help in one language. */
export default async function HelpIndex({ params }: Params) {
	const { lang } = await params
	const { guides, terms } = loadHelp()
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
			<h1>{dict(lang).app.title}</h1>
			<p className="lead">{siteText(lang, "about")}</p>
			<p>
				<Fill text={dict(lang).app.get} values={{ downloads: <Link href={`/${lang}/downloads/`}>{dict(lang).nav.downloads}</Link> }} />
			</p>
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
