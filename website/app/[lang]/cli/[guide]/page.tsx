import { ArrowLeft, BookOpen, Info } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { Fragment } from "react"
import { CodeBlock } from "@/components/code-block"
import { Fill } from "@/components/fill"
import { InlineCode } from "@/components/inline-code"
import { cliAnchor, cliHelp } from "@/lib/cli-help"
import { CLI_GUIDES, type CliCode, findCliGuide } from "@/lib/cli-guides"
import { langOf } from "@/lib/code"
import { alternates, dict, fill, guideText } from "@/lib/i18n"

type Params = { params: Promise<{ lang: string; guide: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	return CLI_GUIDES.map((g) => ({ guide: g.id }))
}

/** The texts of a guide in `lang`; a missing one, or one with another number of steps, stops the build. */
function texts(lang: string, id: string, steps: number) {
	const text = dict(lang).cli.items[id as keyof ReturnType<typeof dict>["cli"]["items"]]
	if (!text) throw new Error(`cli.items.${id} is missing in ${lang}, see lib/i18n/${lang}.ts`)
	if (text.steps.length !== steps) throw new Error(`cli.items.${id} in ${lang}: ${text.steps.length} texts for ${steps} steps`)
	return text
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
	const { lang, guide } = await params
	const g = findCliGuide(guide)
	const text = g && texts(lang, guide, g.steps.length)
	return { title: `${text?.title} – ${dict(lang).cli.title}`, description: text?.intro, alternates: alternates(lang, `cli/${guide}/`) }
}

/**
 * One guide of the command: intro, the steps with their commands and output, a tip, the options of
 * the commands it uses in the overview, the page that explains it in detail, and related guides.
 */
export default async function CliGuidePage({ params }: Params) {
	const { lang, guide: id } = await params
	const guide = findCliGuide(id)
	if (!guide) notFound()
	const all = dict(lang)
	const t = all.cli
	const text = texts(lang, id, guide.steps.length)
	const copy = { copy: all.code.copy, copied: all.code.copied }
	const label = (c: CliCode) => c.file ?? (c.terminal ? fill(all.examples.terminal, { n: c.terminal }) : "Shell")
	const anchors = new Set(cliHelp(lang).blocks.flatMap((b) => (b.kind === "command" ? [b.anchor] : [])))
	const used = [...new Set(guide.steps.flatMap((s) => s.code?.flatMap((c) => (c.file ? [] : c.text.split("\n").flatMap((l) => cliAnchor(l, anchors) ?? []))) ?? []))]
	const more = guide.more === "start/" ? all.start.title : guideText(lang, guide.more.replace(/^examples\/|\/$/g, "")).title
	return (
		<div lang={lang} className="prose">
			<p className="kicker">
				<Link href={`/${lang}/cli/`}>
					<ArrowLeft size="1em" aria-hidden />
					{t.allGuides}
				</Link>
			</p>
			<h1>{text.title}</h1>
			<p className="lead">{text.intro}</p>
			<ol className="steps">
				{guide.steps.map((s, i) => (
					<li key={i}>
						<InlineCode text={text.steps[i]!} />
						{s.code?.map((c, j) => (
							<CodeBlock key={j} label={label(c)} code={c.text} lang={c.file ? langOf(c.file) : "shell"} terminal={c.file ? undefined : c.terminal} {...copy} />
						))}
						{s.output && <CodeBlock label={all.examples.output} code={s.output} output {...copy} />}
					</li>
				))}
			</ol>
			<div className="note">
				<p className="note-title">
					<Info size="1em" aria-hidden />
					{t.tip}
				</p>
				<p>
					<InlineCode text={text.tip} />
				</p>
			</div>
			{used.length > 0 && (
				<p>
					<Fill
						text={t.options}
						values={{
							list: used.map((a, k) => (
								<Fragment key={a}>
									{k > 0 && ", "}
									<Link href={`/${lang}/cli/commands/#${a}`}>
										<code>alligator {a.replaceAll("-", " ")}</code>
									</Link>
								</Fragment>
							)),
						}}
					/>
				</p>
			)}
			<h2>{t.more}</h2>
			<p>
				<Link href={`/${lang}/${guide.more}`}>
					<BookOpen size="1em" aria-hidden /> {more}
				</Link>
			</p>
			<h2>{t.related}</h2>
			<ul>
				{guide.related.map((r) => (
					<li key={r}>
						<Link href={`/${lang}/cli/${r}/`}>{texts(lang, r, findCliGuide(r)!.steps.length).title}</Link>
					</li>
				))}
			</ul>
		</div>
	)
}
