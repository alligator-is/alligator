import { ArrowLeft, ArrowRight, BookOpen, Flag, Lightbulb } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { CodeBlock } from "@/components/code-block"
import { langOf } from "@/lib/code"
import { InlineCode } from "@/components/inline-code"
import { Measurements } from "@/components/measurements"
import { alternates, dict, fill, guideText } from "@/lib/i18n"
import { EXAMPLES, type Example, findExample, GET, GITIGNORE, inOrder, type Code, type Step } from "@/lib/examples"
import { sketchHtml } from "@/lib/sequence"
import { sketchOf } from "@/lib/sketch"
import { sourceUrl } from "@/lib/api"
import { specLang, specSections } from "@/lib/spec"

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
	const text = guideText(lang, slug)
	return { title: text.title, description: text.summary, alternates: alternates(lang, `examples/${slug}/`) }
}

/**
 * A tutorial: what you have at the end and who talks to whom, what it needs, its steps with commands,
 * files and output, how to test it, how to stop, and the tutorials before and after it.
 */
export default async function ExamplePage({ params }: Props) {
	const { lang, slug } = await params
	const e = findExample(slug)
	const all = dict(lang)
	const t = all.examples
	if (!e) notFound()
	const text = guideText(lang, slug)
	if (text.steps.length !== e.steps.length || text.test.length !== e.test.length) {
		throw new Error(`examples.items.${slug} in ${lang}: ${text.steps.length}/${text.test.length} texts for ${e.steps.length}/${e.test.length} steps`)
	}
	if (text.charts?.length !== e.measured?.charts.length) throw new Error(`examples.items.${slug} in ${lang}: texts and charts do not match`)
	const sketch = sketchOf(e, text, `examples.items.${slug} in ${lang}`)
	const order = inOrder()
	const at = order.indexOf(e)
	const [prev, next] = [order[at - 1], order[at + 1]]
	const copy = { copy: all.code.copy, copied: all.code.copied }
	const label = (c: Code) => c.file ?? [c.terminal ? fill(t.terminal, { n: c.terminal }) : "Shell", c.shell].filter(Boolean).join(" · ")
	/** The terms a place of the tutorial uses first, folded away below its text. */
	const terms = (where: string) => {
		const list = e.terms[where]
		if (!list?.length) return null
		return (
			<details className="terms">
				<summary>
					<BookOpen size="1em" aria-hidden />
					{fill(t.termsLabel, { terms: list.map((k) => t.terms[k].name).join(", ") })}
				</summary>
				<dl>
					{list.map((k) => (
						<div key={k}>
							<dt>{t.terms[k].name}</dt>
							<dd>
								<InlineCode text={t.terms[k].text} />
							</dd>
						</div>
					))}
				</dl>
			</details>
		)
	}
	const step = (s: Step, words: Words, id: string) => (
		<section key={id} aria-labelledby={id}>
			<h3 id={id}>{words.title}</h3>
			{words.text && (
				<p>
					<InlineCode text={words.text} />
				</p>
			)}
			{terms(id)}
			{s.code?.map((c, i) => (
				<CodeBlock key={i} label={label(c)} code={c.text} lang={c.file ? langOf(c.file) : "shell"} terminal={c.file ? undefined : c.terminal} {...copy} />
			))}
			{s.output && <CodeBlock label={t.output} code={s.output} output {...copy} />}
		</section>
	)
	const pagerLink = (other: Example | undefined, way: "prev" | "next") =>
		other && (
			<Link className={`pager-${way}`} href={`/${lang}/examples/${other.slug}/`}>
				<span className="pager-way">
					{way === "prev" && <ArrowLeft size="1em" aria-hidden />}
					{t[way]}
					{way === "next" && <ArrowRight size="1em" aria-hidden />}
				</span>
				<span className="pager-title">{guideText(lang, other.slug).title}</span>
			</Link>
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
			{terms("intro")}
			<div className="note goal">
				<p className="note-title">
					<Flag size="1em" aria-hidden />
					{t.goal}
				</p>
				<p>
					<InlineCode text={text.goal} />
				</p>
			</div>

			{e.measured && text.charts && (
				<>
					<h2>{t.charts}</h2>
					{text.panels && <p>{text.panels}</p>}
					<Measurements all={e.measured} words={text.charts} lang={lang} label={text.panels ?? t.system} />
				</>
			)}

			<h2>{t.sketchTitle}</h2>
			<p className="sketch-text">{t.sketchText}</p>
			<div dangerouslySetInnerHTML={{ __html: sketchHtml(sketch) }} />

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
					const code = GET[n]
					return (
						<div key={n}>
							<p>
								<InlineCode text={t.needs[n]} />
							</p>
							{code && <CodeBlock label="Shell" lang="shell" code={code} {...copy} />}
						</div>
					)
				})}
			</div>
			<aside className="note tips" aria-label={t.tipsTitle}>
				<p className="note-title">
					<Lightbulb size="1em" aria-hidden />
					{t.tipsTitle}
				</p>
				<ul>
					{t.tips.map((tip) => (
						<li key={tip}>
							<InlineCode text={tip} />
						</li>
					))}
				</ul>
			</aside>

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
				{specSections(e.spec, lang).map(({ id, title }) => (
					<li key={id} lang={specLang(lang)}>
						<Link href={`/${lang}/spec/#${id}`}>{title}</Link>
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

			<nav className="pager" aria-label={t.pagerLabel}>
				{pagerLink(prev, "prev")}
				{pagerLink(next, "next")}
			</nav>
		</div>
	)
}
