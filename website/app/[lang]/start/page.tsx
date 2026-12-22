import type { Metadata } from "next"
import Link from "next/link"
import { CodeBlock } from "@/components/code-block"
import { Fill } from "@/components/fill"
import { InstallList } from "@/components/install-list"
import { sourceUrl } from "@/lib/api"
import { alternates, dict } from "@/lib/i18n"
import { CLI, projects } from "@/lib/start"

type Props = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).start
	return { title: t.title, description: t.description, alternates: alternates(lang, "start/") }
}

/** For developers: install, a first project with a method and a stream per library, a node run by the command. */
export default async function Start({ params }: Props) {
	const { lang } = await params
	const all = dict(lang)
	const t = all.start
	const copy = { copy: all.code.copy, copied: all.code.copied }
	const list = projects()
	const streams = Object.fromEntries(list.map((p) => [p.id, <a href={sourceUrl(p.streams)}>{p.name}</a>]))
	const names = { hello: <code>hello</code>, count: <code>count</code>, cmd: <code>alligator</code>, rootInit: <code>root init</code> }
	return (
		<div className="prose">
			<h1>{t.title}</h1>
			<p className="lead">
				<Fill text={t.lead} values={names} />
			</p>
			<div className="note">
				<p>{t.notYet}</p>
			</div>

			<h2>{t.installTitle}</h2>
			<InstallList lang={lang} />

			<h2>{t.projectTitle}</h2>
			<p>
				<Fill text={t.projectText} values={names} />
			</p>
			{list.map((p) => (
				<section key={p.id} aria-labelledby={`project-${p.id}`}>
					<h3 id={`project-${p.id}`}>{p.name}</h3>
					<CodeBlock label={t.setup} code={p.setup} {...copy} />
					<CodeBlock label={p.file} code={p.code} {...copy} />
					<CodeBlock label={t.run} code={p.run} {...copy} />
					<CodeBlock label={t.output} code={p.output} {...copy} />
					<p>
						<Link href={`/${lang}/examples/${p.example}/`}>{t.tutorial}</Link> ·{" "}
						<Link href={`/${lang}/api/${p.id}/`}>
							{t.apiRef} ({p.name})
						</Link>
					</p>
				</section>
			))}

			<h2>{t.streamsTitle}</h2>
			<p>
				<Fill text={t.streamsText} values={{ ...names, ...streams }} />
			</p>

			<h2>{t.cliTitle}</h2>
			<p>
				<Fill text={t.cliText} values={names} />
			</p>
			<CodeBlock label="methods.ts" code={CLI.module} {...copy} />
			<CodeBlock label="Shell" code={CLI.start} {...copy} />
			<p>{t.cliCall}</p>
			<CodeBlock label="Shell" code={CLI.call} {...copy} />

			<h2>{t.moreTitle}</h2>
			<ul className="tiles">
				{(["spec", "api", "examples", "app"] as const).map((id) => (
					<li key={id}>
						<Link href={`/${lang}/${id}/`}>
							<span className="tile-title">{all.nav[id]}</span>
							<span className="tile-text">{all.home.pages[id]}</span>
						</Link>
					</li>
				))}
			</ul>
		</div>
	)
}
