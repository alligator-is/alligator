import { ArrowLeft, Info, MapPin } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { Screenshot } from "@/components/screenshot"
import { findGuide, helpText, loadHelp } from "@/lib/help"
import { alternates } from "@/lib/i18n"
import { siteText } from "@/lib/langs"

type Params = { params: Promise<{ lang: string; guide: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	return loadHelp().guides.map((g) => ({ guide: g.id }))
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
	const { lang, guide } = await params
	return {
		title: `${helpText(lang, `help.${guide}.title`)} – ${helpText(lang, "workspace.help")}`,
		description: helpText(lang, `help.${guide}.intro`),
		alternates: alternates(lang, `app/${guide}/`),
	}
}

/** One guide: intro, a picture of the app, the steps (some with their own picture), a tip and related guides. */
export default async function GuidePage({ params }: Params) {
	const { lang, guide: id } = await params
	const guide = findGuide(id)
	if (!guide) notFound()
	const t = (key: string) => helpText(lang, key)
	const title = t(`help.${id}.title`)
	return (
		<div lang={lang} className="prose">
			<p className="kicker">
				<Link href={`/${lang}/app/`}>
					<ArrowLeft size="1em" aria-hidden />
					{siteText(lang, "allGuides")}
				</Link>
			</p>
			<h1>{title}</h1>
			<p className="lead">{t(`help.${id}.intro`)}</p>
			<Screenshot lang={lang} name={id} alt={title} placeholder />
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
						<Screenshot lang={lang} name={`${id}-${i + 1}`} alt={t(`help.${id}.${i + 1}`)} />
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
								<Link href={`/${lang}/app/${r}/`}>{t(`help.${r}.title`)}</Link>
							</li>
						))}
					</ul>
				</>
			)}
		</div>
	)
}
