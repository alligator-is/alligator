import type { Metadata } from "next"
import Link from "next/link"
import { alternates, dict } from "@/lib/i18n"
import { EXAMPLES } from "@/lib/examples"

type Props = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).examples
	return { title: t.title, description: t.description, alternates: alternates(lang, "examples/") }
}

export default async function Examples({ params }: Props) {
	const { lang } = await params
	const t = dict(lang).examples
	return (
		<>
			<h1>{t.title}</h1>
			<p className="lead">{t.lead}</p>
			<ul className="tiles">
				{EXAMPLES.map((e) => (
					<li key={e.slug}>
						<Link href={`/${lang}/examples/${e.slug}/`}>
							<span className="tile-title">{t.items[e.slug]?.title}</span>
							<span className="tile-text">{t.items[e.slug]?.summary}</span>
						</Link>
					</li>
				))}
			</ul>
		</>
	)
}
