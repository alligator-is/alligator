import { ArrowLeft, Construction } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { CodeBlock } from "@/components/code-block"
import { alternates, dict } from "@/lib/i18n"
import { EXAMPLES, findExample } from "@/lib/examples"
import { findSpecSection, specAnchor } from "@/lib/spec"

type Props = { params: Promise<{ lang: string; slug: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	return EXAMPLES.map((e) => ({ slug: e.slug }))
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang, slug } = await params
	const text = dict(lang).examples.items[slug]
	return { title: text?.title, description: text?.summary, alternates: alternates(lang, `examples/${slug}/`) }
}

export default async function ExamplePage({ params }: Props) {
	const { lang, slug } = await params
	const e = findExample(slug)
	const t = dict(lang).examples
	const text = t.items[slug]
	if (!e || !text) notFound()
	const copy = dict(lang).code
	return (
		<div className="prose">
			<p className="kicker">
				<Link href={`/${lang}/examples/`}>
					<ArrowLeft size="1em" aria-hidden />
					{t.all}
				</Link>
			</p>
			<h1>{text.title}</h1>
			<p className="lead">{text.intro}</p>
			<div className="note">
				<p className="note-title">
					<Construction size="1em" aria-hidden />
					{t.outline}
				</p>
				<p>{t.outlineText}</p>
			</div>
			<h2>{t.what}</h2>
			<ol>
				{text.outline.map((step) => (
					<li key={step}>{step}</li>
				))}
			</ol>
			{e.code && (
				<>
					<h2>{t.firstLook}</h2>
					<CodeBlock label={e.code.label} code={e.code.text} copy={copy.copy} copied={copy.copied} />
				</>
			)}
			<h2>{t.readOn}</h2>
			<ul>
				{e.spec.map((n) => (
					<li key={n} lang="de">
						<Link href={`/${lang}/spec/${specAnchor(n, lang)}`}>{findSpecSection(n, lang)?.title}</Link>
					</li>
				))}
				{e.files.map((f) => (
					<li key={f}>
						{t.inRepo} <code>{f}</code>
					</li>
				))}
			</ul>
		</div>
	)
}
