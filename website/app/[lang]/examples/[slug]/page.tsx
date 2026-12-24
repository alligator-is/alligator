import { ArrowLeft } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { CodeBlock } from "@/components/code-block"
import { langOf } from "@/lib/code"
import { InlineCode } from "@/components/inline-code"
import { alternates, dict, fill } from "@/lib/i18n"
import { BEFORE_RELEASE, EXAMPLES, findExample, GITIGNORE, type Code, type Step } from "@/lib/examples"
import { sourceUrl } from "@/lib/api"
import { findSpecSection, specAnchor, specLang } from "@/lib/spec"

type Props = { params: Promise<{ lang: string; slug: string }> }
type Words = { title: string; text: string }

/** Pairs each step with its text; the page checks before that both lists are equally long. */
function withWords(steps: Step[], words: Words[]): [Step, Words][] {
	return steps.flatMap((s, i) => {
		const w = words[i]
		return w ? [[s, w] as [Step, Words]] : []
	})
}

export const dynamicParams = false

export function generateStaticParams() {
	return EXAMPLES.map((e) => ({ slug: e.slug }))
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang, slug } = await params
	const text = dict(lang).examples.items[slug]
	return { title: text?.title, description: text?.summary, alternates: alternates(lang, `examples/${slug}/`) }
}

/** A tutorial: what it needs, its steps with commands, files and output, how to test it, how to stop. */
export default async function ExamplePage({ params }: Props) {
	const { lang, slug } = await params
	const e = findExample(slug)
	const all = dict(lang)
	const t = all.examples
	const text = t.items[slug]
	if (!e || !text) notFound()
	if (text.steps.length !== e.steps.length || text.test.length !== e.test.length) {
		throw new Error(`examples.items.${slug} in ${lang}: ${text.steps.length}/${text.test.length} texts for ${e.steps.length}/${e.test.length} steps`)
	}
	const copy = { copy: all.code.copy, copied: all.code.copied }
	const label = (c: Code) => c.file ?? [c.terminal ? fill(t.terminal, { n: c.terminal }) : "Shell", c.shell].filter(Boolean).join(" · ")
	const step = (s: Step, words: Words, id: string) => (
		<section key={id} aria-labelledby={id}>
			<h3 id={id}>{words.title}</h3>
			{words.text && (
				<p>
					<InlineCode text={words.text} />
				</p>
			)}
			{s.code?.map((c, i) => <CodeBlock key={i} label={label(c)} code={c.text} lang={c.file ? langOf(c.file) : "shell"} {...copy} />)}
			{s.output && <CodeBlock label={t.output} code={s.output} {...copy} />}
		</section>
	)
	return (
		<div className="prose">
			<p className="kicker">
				<Link href={`/${lang}/examples/`}>
					<ArrowLeft size="1em" aria-hidden />
					{t.all}
				</Link>
			</p>
			<h1>{text.title}</h1>
			<p className="lead">
				<InlineCode text={text.intro} />
			</p>

			<h2>{t.need}</h2>
			<ul>
				{text.needs.map((n) => (
					<li key={n}>
						<InlineCode text={n} />
					</li>
				))}
			</ul>
			<div className="note">
				{e.needs.map((n) => {
					const code = BEFORE_RELEASE[n]
					return (
						<div key={n}>
							<p>
								<InlineCode text={t.needs[n]} />
							</p>
							{code && <CodeBlock label="Shell" lang="shell" code={code} {...copy} />}
						</div>
					)
				})}
				<p>
					<InlineCode text={t.terminals} />
				</p>
			</div>

			<h2>{t.steps}</h2>
			<ol className="steps">
				{withWords(e.steps, text.steps).map(([s, w], i) => (
					<li key={i}>{step(s, w, `step-${i + 1}`)}</li>
				))}
			</ol>

			<h2>{t.test}</h2>
			{withWords(e.test, text.test).map(([s, w], i) => step(s, w, `test-${i + 1}`))}

			<h2>{t.stop}</h2>
			<p>
				<InlineCode text={t.stopText} />
			</p>
			<CodeBlock label=".gitignore" code={GITIGNORE} {...copy} />

			<h2>{t.readOn}</h2>
			<ul>
				{e.spec.map((n) => (
					<li key={n} lang={specLang(lang)}>
						<Link href={`/${lang}/spec/${specAnchor(n, lang)}`}>{findSpecSection(n, lang)?.title}</Link>
					</li>
				))}
				{e.files.map((f) => (
					<li key={f}>
						{t.inRepo}{" "}
						<a href={sourceUrl(f)}>
							<code>{f}</code>
						</a>
					</li>
				))}
			</ul>
		</div>
	)
}
