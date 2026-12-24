import { ArrowLeft } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { ApiDoc } from "@/components/api-doc"
import { ApiNote } from "@/components/api-note"
import { ApiSearch, type ApiEntry } from "@/components/api-search"
import { CodeBlock } from "@/components/code-block"
import { anchors, findLibrary, loadApi, summary } from "@/lib/api"
import { apiText } from "@/lib/api-i18n"
import { fold } from "@/lib/fold"
import { alternates, dict, fill } from "@/lib/i18n"

type Props = { params: Promise<{ lang: string; code: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	return loadApi().map((l) => ({ code: l.id }))
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang, code } = await params
	const library = findLibrary(code)
	const t = dict(lang).api
	return { title: fill(t.library, { name: library?.name ?? code }), description: t.description, alternates: alternates(lang, `api/${code}/`) }
}

/** One library: how to get it, a search over all its entries, and its modules or files. */
export default async function ApiLibraryPage({ params }: Props) {
	const { lang, code } = await params
	const library = findLibrary(code)
	if (!library) notFound()
	const all = dict(lang)
	const t = all.api
	const entries: ApiEntry[] = library.modules.flatMap((m) => {
		const ids = anchors(m)
		return m.items.map((item, i) => {
			// The search finds an entry by its name, its summary as shown, and its English summary.
			const text = summary(apiText(item.doc, lang).text)
			const english = lang === "en" ? "" : summary(item.doc)
			return { name: item.name, kind: item.kind, module: m.title, href: `/${lang}/api/${code}/${m.id}/#${ids[i]}`, summary: text, folded: fold(`${item.name} ${text} ${english}`), foldedName: fold(item.name) }
		})
	})
	const texts = { search: fill(t.search, { name: library.name }), searchHint: t.searchHint, none: t.none, one: t.one, many: t.many, more: t.more }
	return (
		<div className="api">
			<p className="kicker">
				<Link href={`/${lang}/api/`}>
					<ArrowLeft size="1em" aria-hidden />
					{t.title}
				</Link>
			</p>
			<h1>{fill(t.library, { name: library.name })}</h1>
			<ApiNote lang={lang} path={`api/${code}/`} />
			<div className="api-get">
				<CodeBlock label={t.install} code={library.package} lang="shell" copy={all.code.copy} copied={all.code.copied} />
				<CodeBlock label={t.use} code={library.usage} lang={(["ts", "go", "rust"] as const).find((l) => l === code)} copy={all.code.copy} copied={all.code.copied} />
			</div>
			<ApiDoc doc={library.doc} lang={lang} />
			<ApiSearch texts={texts} entries={entries} />
			<h2>{code === "go" ? t.fileList : t.moduleList}</h2>
			<ul className="tiles">
				{library.modules.map((m) => {
					const shown = apiText(m.doc, lang)
					return (
						<li key={m.id}>
							<Link href={`/${lang}/api/${code}/${m.id}/`}>
								<span className="tile-title">
									<code>{m.title}</code>
								</span>
								<span className="tile-text" lang={shown.lang}>
									{summary(shown.text) || m.items.map((i) => i.name).slice(0, 4).join(", ")}
								</span>
							</Link>
						</li>
					)
				})}
			</ul>
		</div>
	)
}
