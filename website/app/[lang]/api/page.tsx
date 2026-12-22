import type { Metadata } from "next"
import Link from "next/link"
import { ApiNote } from "@/components/api-note"
import { itemCount, loadApi } from "@/lib/api"
import { alternates, dict, fill } from "@/lib/i18n"

type Props = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).api
	return { title: t.title, description: t.description, alternates: alternates(lang, "api/") }
}

/** The three libraries, each with the number of its public entries. */
export default async function ApiIndex({ params }: Props) {
	const { lang } = await params
	const t = dict(lang).api
	return (
		<>
			<h1>{t.title}</h1>
			<p className="lead">{t.lead}</p>
			<ApiNote lang={lang} path="api/" />
			<ul className="tiles">
				{loadApi().map((l) => (
					<li key={l.id}>
						<Link href={`/${lang}/api/${l.id}/`}>
							<span className="tile-title">{fill(t.library, { name: l.name })}</span>
							<span className="tile-text">
								<code>{l.package}</code>
								<br />
								{fill(t.count, { n: itemCount(l), m: l.modules.length, unit: l.id === "go" ? t.files : t.modules })}
							</span>
						</Link>
					</li>
				))}
			</ul>
		</>
	)
}
