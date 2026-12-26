import type { Metadata } from "next"
import Link from "next/link"
import { InlineCode } from "@/components/inline-code"
import { alternates, dict, fill, guideText } from "@/lib/i18n"
import { EXAMPLES, type Example, GROUPS, type Need } from "@/lib/examples"

type Props = { params: Promise<{ lang: string }> }

/** What a need is called on a tile; names of programs, the same in every language. */
const NEED_NAMES: Record<Need, string> = { cli: "alligator", ts: "Node.js", go: "Go", rust: "Rust" }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).examples
	return { title: t.title, description: t.description, alternates: alternates(lang, "examples/") }
}

/** The tutorials, group by group: where to start, your own methods, more, running a service. */
export default async function Examples({ params }: Props) {
	const { lang } = await params
	const t = dict(lang).examples
	const tile = (e: Example) => (
		<li key={e.slug}>
			<Link href={`/${lang}/examples/${e.slug}/`}>
				<span className="tile-title">{guideText(lang, e.slug).title}</span>
				<span className="tile-text">{guideText(lang, e.slug).summary}</span>
				<span className="tile-meta">
					{[...e.needs.map((n) => NEED_NAMES[n]), ...(e.tools ?? [])].map((name) => (
						<span key={name} className="tile-need">
							{name}
						</span>
					))}
					<span className="tile-steps">{fill(t.stepCount, { n: e.steps.length })}</span>
				</span>
			</Link>
		</li>
	)
	return (
		<>
			<h1>{t.title}</h1>
			<p className="lead">{t.lead}</p>
			{GROUPS.map((g) => (
				<section key={g} aria-labelledby={`group-${g}`} className="tile-group">
					<h2 id={`group-${g}`}>{t.groups[g].title}</h2>
					<p className="tile-group-text">
						<InlineCode text={t.groups[g].text} />
					</p>
					<ul className="tiles">{EXAMPLES.filter((e) => e.group === g).map(tile)}</ul>
				</section>
			))}
		</>
	)
}
