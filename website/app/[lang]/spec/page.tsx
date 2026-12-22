import { Languages } from "lucide-react"
import type { Metadata } from "next"
import { Fill } from "@/components/fill"
import { SpecSearch } from "@/components/spec-search"
import { SpecToc } from "@/components/spec-toc"
import { alternates, dict, fill } from "@/lib/i18n"
import { loadSpec, SEARCH_EXAMPLE, type Spec, type SpecSection } from "@/lib/spec"

type Props = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).spec
	return { title: t.title, description: t.description, alternates: alternates(lang, "spec/") }
}

function Section({ s, anchor }: { s: SpecSection; anchor: string }) {
	const Heading = s.depth === 2 ? "h2" : "h3"
	return (
		<section data-spec-section={s.id} data-title={s.title}>
			<Heading id={s.id}>
				<span dangerouslySetInnerHTML={{ __html: s.titleHtml }} />
				<a className="anchor" href={`#${s.id}`} aria-label={fill(anchor, { title: s.title })}>
					#
				</a>
			</Heading>
			<div dangerouslySetInnerHTML={{ __html: s.html }} />
		</section>
	)
}

/**
 * Which text the reader gets and why: a translation of the German original, the English one
 * when there is none in their language, or the original itself; and whether the original has
 * changed since the translation was made.
 */
function LangNote({ spec, lang }: { spec: Spec; lang: string }) {
	const t = dict(lang).spec
	if (lang === "de") return null
	if (spec.lang === "de")
		return (
			<Note title={t.onlyGerman} lang={lang}>
				<p>{t.onlyGermanText}</p>
			</Note>
		)
	const original = (
		<a href="/de/spec/" hrefLang="de">
			{t.original}
		</a>
	)
	const own = spec.lang === lang
	return (
		<Note title={own ? t.translated : t.fallback} lang={lang}>
			<p>
				<Fill text={own ? t.translatedText : t.fallbackText} values={{ original }} />
			</p>
			{spec.translation && !spec.translation.current && (
				<p>
					<Fill text={fill(t.behind, { from: spec.translation.from })} values={{ original }} />
				</p>
			)}
		</Note>
	)
}

function Note({ title, lang, children }: { title: string; lang: string; children: React.ReactNode }) {
	return (
		<div className="note lang-note" lang={lang}>
			<p className="note-title">
				<Languages size="1em" aria-hidden />
				{title}
			</p>
			{children}
		</div>
	)
}

/** The specification in the reader's language where translated, with search, contents and notes. */
export default async function SpecPage({ params }: Props) {
	const { lang } = await params
	const t = dict(lang).spec
	const spec = loadSpec(lang)
	const word = SEARCH_EXAMPLE[spec.lang] ?? SEARCH_EXAMPLE.de!
	const texts = { search: t.search, searchHint: fill(t.searchHint, { word }), none: t.none, one: t.one, many: t.many, more: t.more }
	return (
		<div className="spec wide">
			<aside className="spec-side" aria-label={t.side}>
				<SpecSearch texts={texts} />
				<SpecToc sections={spec.sections} title={t.contents} label={t.contentsLabel} />
			</aside>
			<article className="prose" lang={spec.lang}>
				<p className="kicker" lang={lang}>
					{fill(t.kicker, { version: spec.version })}
				</p>
				<h1>{spec.title}</h1>
				<LangNote spec={spec} lang={lang} />
				<div className="note" lang={lang}>
					<p>
						<Fill
							text={spec.lang === "de" ? t.license : t.licenseTranslated}
							values={{
								title: <span lang={spec.lang}>{spec.title}</span>,
								cc: (
									<a href="https://creativecommons.org/licenses/by/4.0/" rel="license">
										CC BY 4.0
									</a>
								),
							}}
						/>
					</p>
				</div>
				<div dangerouslySetInnerHTML={{ __html: spec.introHtml }} />
				{spec.sections.map((s) => (
					<Section key={s.id} s={s} anchor={t.anchor} />
				))}
			</article>
		</div>
	)
}
