import { Languages } from "lucide-react"
import type { Metadata } from "next"
import { Fill } from "@/components/fill"
import { SpecSearch } from "@/components/spec-search"
import { SpecToc } from "@/components/spec-toc"
import { alternates, dict, fill } from "@/lib/i18n"
import { loadSpec, type SpecSection } from "@/lib/spec"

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

/** The specification as written (German), with search, contents and notes in the reader's language. */
export default async function SpecPage({ params }: Props) {
	const { lang } = await params
	const t = dict(lang).spec
	const spec = loadSpec()
	const texts = { search: t.search, searchHint: t.searchHint, none: t.none, one: t.one, many: t.many, more: t.more }
	return (
		<div className="spec wide">
			<aside className="spec-side" aria-label={t.side}>
				<SpecSearch texts={texts} />
				<SpecToc sections={spec.sections} title={t.contents} label={t.contentsLabel} />
			</aside>
			<article className="prose" lang="de">
				<p className="kicker" lang={lang}>
					{fill(t.kicker, { version: spec.version })}
				</p>
				<h1>{spec.title}</h1>
				{t.onlyGerman && (
					<div className="note only-german" lang={lang}>
						<p className="note-title">
							<Languages size="1em" aria-hidden />
							{t.onlyGerman}
						</p>
						<p>{t.onlyGermanText}</p>
					</div>
				)}
				<div className="note" lang={lang}>
					<p>
						<Fill
							text={t.license}
							values={{
								title: <span lang="de">{spec.title}</span>,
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
