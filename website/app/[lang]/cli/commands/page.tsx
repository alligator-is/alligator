import { ArrowLeft, Info } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { Fragment } from "react"
import { cliHelp, cliVersion, type HelpBlock } from "@/lib/cli-help"
import { alternates, dict, fill } from "@/lib/i18n"
import { findSpecSection, specAnchor } from "@/lib/spec"

type Params = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Params): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).cli
	return { title: `${t.overview.title} – ${t.title}`, description: t.overview.description, alternates: alternates(lang, "cli/commands/") }
}

/** A text of the help: options as code, "SPEC 11.1" as a link into the specification, a line break where the help has one. */
function HelpText({ text, lang }: { text: string; lang: string }) {
	return text.split("\n").map((line, i) => (
		<Fragment key={i}>
			{i > 0 && <br />}
			{line.split(/(--[a-z][\w-]*|\bSPEC \d+(?:\.\d+)*)/g).map((part, j) => {
				if (j % 2 === 0) return <Fragment key={j}>{part}</Fragment>
				if (part.startsWith("--")) return <code key={j}>{part}</code>
				const n = part.slice(5)
				return findSpecSection(n, lang) ? (
					<Link key={j} href={`/${lang}/spec/${specAnchor(n, lang)}`}>
						{part}
					</Link>
				) : (
					<Fragment key={j}>{part}</Fragment>
				)
			})}
		</Fragment>
	))
}

type Command = Extract<HelpBlock, { kind: "command" }>
/** The help in order: paragraphs, and the commands in runs of the same first word. */
type Part = { kind: "text"; text: string } | { kind: "group"; id: string; name: string; commands: Command[] }

function parts(blocks: HelpBlock[]): Part[] {
	const out: Part[] = []
	const seen = new Map<string, number>()
	for (const b of blocks) {
		if (b.kind === "title" || (b.kind === "text" && b.end)) continue
		if (b.kind === "text") {
			out.push({ kind: "text", text: b.text })
			continue
		}
		const last = out.at(-1)
		if (last?.kind === "group" && last.name === b.group) {
			last.commands.push(b)
			continue
		}
		const n = (seen.get(b.group) ?? 0) + 1
		seen.set(b.group, n)
		out.push({ kind: "group", id: n > 1 ? `group-${b.group}-${n}` : `group-${b.group}`, name: b.group, commands: [b] })
	}
	return out
}

/**
 * All commands of `alligator`, from its own help: a list of the commands, then per command its usage
 * and what it does, with the paragraphs of the help in between and its last lines as a note.
 */
export default async function CliCommands({ params }: Params) {
	const { lang } = await params
	const all = dict(lang)
	const t = all.cli
	const { blocks, untranslated } = cliHelp(lang)
	const list = parts(blocks)
	const groups = list.filter((p) => p.kind === "group")
	const firstOf = groups.filter((g, i) => groups.findIndex((h) => h.name === g.name) === i)
	const end = blocks.filter((b) => b.kind === "text" && b.end)
	return (
		<div lang={lang} className="prose">
			<p className="kicker">
				<Link href={`/${lang}/cli/`}>
					<ArrowLeft size="1em" aria-hidden />
					{t.title}
				</Link>
			</p>
			<h1>{t.overview.title}</h1>
			<p className="lead">{fill(t.overview.lead, { version: cliVersion() })}</p>
			{untranslated > 0 && (
				<div className="note">
					<p>{fill(t.overview.untranslated, { n: untranslated })}</p>
				</div>
			)}
			<nav aria-label={t.overview.toc} className="cli-toc">
				<ul>
					{firstOf.map((g) => (
						<li key={g.id}>
							<a href={`#${g.id}`}>
								<code>{g.name}</code>
							</a>
						</li>
					))}
				</ul>
			</nav>
			{list.map((p, i) =>
				p.kind === "text" ? (
					<p key={i} className="cli-text">
						<HelpText text={p.text} lang={lang} />
					</p>
				) : (
					<section key={p.id} aria-labelledby={p.id}>
						<h2 id={p.id}>
							<code>alligator {p.name}</code>
						</h2>
						<dl className="cli-commands">
							{p.commands.map((c) => (
								<div key={c.anchor} id={c.anchor}>
									<dt>
										<code>alligator {c.usage}</code>
									</dt>
									{c.text && (
										<dd>
											<HelpText text={c.text} lang={lang} />
										</dd>
									)}
								</div>
							))}
						</dl>
					</section>
				),
			)}
			{end.length > 0 && (
				<div className="note">
					<p className="note-title">
						<Info size="1em" aria-hidden />
						{t.tip}
					</p>
					{end.map((b, i) => (
						<p key={i}>
							<HelpText text={b.text} lang={lang} />
						</p>
					))}
				</div>
			)}
		</div>
	)
}
