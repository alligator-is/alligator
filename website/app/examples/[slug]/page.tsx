import { ArrowLeft, Construction } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { CodeBlock } from "@/components/code-block"
import { EXAMPLES, findExample } from "@/lib/examples"
import { findSpecSection, specAnchor } from "@/lib/spec"

type Params = { params: Promise<{ slug: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	return EXAMPLES.map((e) => ({ slug: e.slug }))
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
	const e = findExample((await params).slug)
	return { title: e?.title ?? "Example", description: e?.summary }
}

export default async function ExamplePage({ params }: Params) {
	const e = findExample((await params).slug)
	if (!e) notFound()
	return (
		<div className="prose">
			<p className="kicker">
				<Link href="/examples/">
					<ArrowLeft size="1em" aria-hidden />
					All examples
				</Link>
			</p>
			<h1>{e.title}</h1>
			<p className="lead">{e.intro}</p>
			<div className="note">
				<p className="note-title">
					<Construction size="1em" aria-hidden />
					Outline
				</p>
				<p>The full tutorial follows with the first release. Until then this page shows what it will cover.</p>
			</div>
			<h2>What you will do</h2>
			<ol>
				{e.outline.map((step) => (
					<li key={step}>{step}</li>
				))}
			</ol>
			{e.code && (
				<>
					<h2>A first look</h2>
					<CodeBlock label={e.code.label} code={e.code.text} />
				</>
			)}
			<h2>Read on</h2>
			<ul>
				{e.spec.map((n) => (
					<li key={n} lang="de">
						<Link href={specAnchor(n)}>{findSpecSection(n)?.title}</Link>
					</li>
				))}
				{e.files.map((f) => (
					<li key={f}>
						In the repository: <code>{f}</code>
					</li>
				))}
			</ul>
		</div>
	)
}
