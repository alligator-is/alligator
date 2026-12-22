import { ArrowLeft } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { ApiDoc } from "@/components/api-doc"
import { ApiNote } from "@/components/api-note"
import { anchors, findLibrary, findModule, loadApi, sourceUrl, summary, twins } from "@/lib/api"
import { apiText } from "@/lib/api-i18n"
import { alternates, dict, fill } from "@/lib/i18n"

type Props = { params: Promise<{ lang: string; code: string; module: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	return loadApi().flatMap((l) => l.modules.map((m) => ({ code: l.id, module: m.id })))
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang, code, module } = await params
	const m = findModule(code, module)
	return {
		title: `${m?.title ?? module} – ${fill(dict(lang).api.library, { name: findLibrary(code)?.name ?? code })}`,
		description: m ? summary(apiText(m.doc, lang).text) || undefined : undefined,
		alternates: alternates(lang, `api/${code}/${module}/`),
	}
}

/**
 * A module (Rust, TypeScript) or file (Go): its comment, then each public entry with its
 * declaration and the same entry in the other two libraries.
 */
export default async function ApiModulePage({ params }: Props) {
	const { lang, code, module } = await params
	const library = findLibrary(code)
	const m = findModule(code, module)
	if (!library || !m) notFound()
	const t = dict(lang).api
	const ids = anchors(m)
	return (
		<div className="api">
			<p className="kicker">
				<Link href={`/${lang}/api/${code}/`}>
					<ArrowLeft size="1em" aria-hidden />
					{fill(t.library, { name: library.name })}
				</Link>
			</p>
			<h1>
				<code>{m.title}</code>
			</h1>
			<p className="api-file">
				{t.source}: <a href={sourceUrl(m.file)}>{m.file}</a>
			</p>
			<ApiNote lang={lang} path={`api/${code}/${module}/`} />
			<ApiDoc doc={m.doc} lang={lang} />
			<nav aria-label={t.contents} className="api-index">
				<h2>{t.contents}</h2>
				<ul>
					{m.items.map((item, i) => (
						<li key={ids[i]}>
							<a href={`#${ids[i]}`}>
								<code>{item.name}</code>
							</a>
						</li>
					))}
				</ul>
			</nav>
			{m.items.map((item, i) => {
				const others = twins(code, m, item, lang)
				return (
					<section key={ids[i]} id={ids[i]} className="api-item">
						<h2>
							<code>{item.name}</code>
							<span className="api-kind">{item.kind}</span>
							<a className="api-source" href={sourceUrl(item.file, item.line)} aria-label={fill(t.sourceOf, { name: item.name })}>
								{t.source}
							</a>
						</h2>
						<pre className="api-sig" tabIndex={0}>
							<code>{item.signature}</code>
						</pre>
						<ApiDoc doc={item.doc} lang={lang} />
						{others.length > 0 && (
							<p className="api-twins">
								{t.alsoIn}:{" "}
								{others.map((o, j) => (
									<span key={o.code}>
										{j > 0 && " · "}
										<Link href={o.href}>
											{o.library} <code>{o.name}</code>
										</Link>
									</span>
								))}
							</p>
						)}
					</section>
				)
			})}
		</div>
	)
}
