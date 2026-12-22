import { ArrowLeft, Info, MapPin } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { LangSwitch } from "@/components/lang-switch"
import { Screenshot } from "@/components/screenshot"
import { findGuide, helpText, loadHelp } from "@/lib/help"
import { siteText } from "@/lib/langs"

type Params = { params: Promise<{ lang: string; guide: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	const { langs, guides } = loadHelp()
	return langs.flatMap((lang) => guides.map((g) => ({ lang, guide: g.id })))
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
	const { lang, guide } = await params
	const langs = loadHelp().langs
	return {
		title: `${helpText(lang, `help.${guide}.title`)} – ${helpText(lang, "workspace.help")}`,
		description: helpText(lang, `help.${guide}.intro`),
		alternates: { languages: Object.fromEntries(langs.map((l) => [l, `/${l}/help/${guide}/`])) },
	}
}

/** One guide: intro, room for a screenshot, the steps, a tip and related guides. */
export default async function GuidePage({ params }: Params) {
	const { lang, guide: id } = await params
	const guide = findGuide(id)
	if (!guide) notFound()
	const t = (key: string) => helpText(lang, key)
	const title = t(`help.${id}.title`)
	return (
		<div lang={lang} className="prose">
			<LangSwitch lang={lang} langs={loadHelp().langs} path={`help/${id}/`} />
			<p className="kicker">
				<Link href={`/${lang}/help/`}>
					<ArrowLeft size="1em" aria-hidden />
					{siteText(lang, "allGuides")}
				</Link>
			</p>
			<h1>{title}</h1>
			<p className="lead">{t(`help.${id}.intro`)}</p>
			<Screenshot lang={lang} title={title} />
			<ol className="steps">
				{guide.steps.map((target, i) => (
					<li key={i}>
						{t(`help.${id}.${i + 1}`)}
						{target && (
							<span className="tag">
								<MapPin size="1em" aria-hidden />
								{siteText(lang, "inApp", { name: t(`workspace.${target}`) })}
							</span>
						)}
					</li>
				))}
			</ol>
			<div className="note">
				<p className="note-title">
					<Info size="1em" aria-hidden />
					{t("help.tip")}
				</p>
				<p>{t(`help.${id}.tip`)}</p>
			</div>
			{guide.related.length > 0 && (
				<>
					<h2>{t("help.related")}</h2>
					<ul>
						{guide.related.map((r) => (
							<li key={r}>
								<Link href={`/${lang}/help/${r}/`}>{t(`help.${r}.title`)}</Link>
							</li>
						))}
					</ul>
				</>
			)}
		</div>
	)
}
