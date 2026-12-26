import type { Metadata } from "next"
import Link from "next/link"
import { CodeBlock } from "@/components/code-block"
import { langOf } from "@/lib/code"
import { Fill } from "@/components/fill"
import { InlineCode } from "@/components/inline-code"
import { Tabs } from "@/components/tabs"
import { sourceUrl } from "@/lib/api"
import { alternates, dict, fill } from "@/lib/i18n"
import { BINSTALL, BINSTALL_CLI, READY_MADE } from "@/lib/install"
import { services, STEPS } from "@/lib/start"

type Props = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).start
	return { title: t.title, description: t.description, alternates: alternates(lang, "start/") }
}

/** For developers: install, a project with one service, run it, call it, add a method, test it. */
export default async function Start({ params }: Props) {
	const { lang } = await params
	const all = dict(lang)
	const t = all.start
	const copy = { copy: all.code.copy, copied: all.code.copied }
	const list = services()
	const terminal = (n: number) => fill(all.examples.terminal, { n })
	const page = (id: string, label: string) => <Link href={`/${lang}/${id}/`}>{label}</Link>
	const p = (text: string) => (
		<p>
			<InlineCode text={text} />
		</p>
	)
	return (
		<div className="prose">
			<h1>{t.title}</h1>
			<p className="lead">{t.lead}</p>
			<ul>
				{t.words.map((w) => (
					<li key={w}>
						<InlineCode text={w} />
					</li>
				))}
			</ul>

			<h2>{t.installTitle}</h2>
			<p>
				<Fill text={t.installText} values={{ cmd: <code>alligator</code> }} />
			</p>
			<CodeBlock label="Shell" lang="shell" code={STEPS.cli} {...copy} />
			{READY_MADE && (
				<>
					<p>
						<Fill text={t.installBinstall} values={{ tool: <a href={BINSTALL}>cargo-binstall</a> }} />
					</p>
					<CodeBlock label="Shell" lang="shell" code={BINSTALL_CLI} {...copy} />
				</>
			)}
			<p>
				<Fill text={t.installReady} values={{ downloads: page("downloads", all.nav.downloads) }} />
			</p>
			<div className="note">{p(t.alpha)}</div>
			{p(t.tools)}

			<h2>{t.projectTitle}</h2>
			{p(t.projectText)}
			<CodeBlock label={terminal(1)} terminal={1} lang="shell" code={STEPS.project} {...copy} />
			{p(t.projectRoot)}

			<h2>{t.serviceTitle}</h2>
			{p(t.serviceText)}
			<Tabs
				group="code"
				label={t.language}
				panels={list.map((s) => ({
					id: s.id,
					name: s.name,
					panel: (
						<>
							<CodeBlock label={terminal(1)} terminal={1} lang="shell" code={s.create} {...copy} />
							{p(t.codeText)}
							<CodeBlock label={s.file} lang={langOf(s.file)} code={s.code} {...copy} />
						</>
					),
				}))}
			/>
			{p(t.treeText)}
			<CodeBlock label={t.files} code={STEPS.tree} {...copy} />

			<h2>{t.runTitle}</h2>
			{p(t.runText)}
			<CodeBlock label={terminal(1)} terminal={1} lang="shell" code={STEPS.run} {...copy} />
			<CodeBlock label={t.output} output code={STEPS.running} {...copy} />
			{p(t.runKey)}

			<h2>{t.callTitle}</h2>
			{p(t.callText)}
			<CodeBlock label={terminal(2)} terminal={2} lang="shell" code={STEPS.call} {...copy} />
			<CodeBlock label={t.output} output code={STEPS.callOutput} {...copy} />
			{p(t.connectText)}
			<CodeBlock label={terminal(2)} terminal={2} lang="shell" code={STEPS.connect} {...copy} />
			{p(t.wrongText)}
			<CodeBlock label={terminal(2)} terminal={2} lang="shell" code={STEPS.wrong} {...copy} />
			<CodeBlock label={t.output} output code={STEPS.wrongOutput} {...copy} />
			<h3>{t.appTitle}</h3>
			<p>
				<Fill text={t.appNote} values={{ downloads: page("downloads", all.nav.downloads) }} />
			</p>
			<ol>
				{t.appSteps.map((s) => (
					<li key={s}>
						<InlineCode text={s} />
					</li>
				))}
			</ol>

			<h2>{t.addTitle}</h2>
			{p(t.addText)}
			<Tabs group="code" label={t.language} panels={list.map((s) => ({ id: s.id, name: s.name, panel: <CodeBlock label={s.file} lang={langOf(s.file)} code={s.add} {...copy} /> }))} />
			{p(t.addSaved)}
			<CodeBlock label={terminal(1)} terminal={1} lang="shell" code={STEPS.restarted} {...copy} />
			<CodeBlock label={terminal(2)} terminal={2} lang="shell" code={STEPS.callAdded} {...copy} />
			<CodeBlock label={t.output} output code={STEPS.callAddedOutput} {...copy} />
			{p(t.idText)}

			<h2>{t.testTitle}</h2>
			{p(t.testText)}
			<Tabs group="code" label={t.language} panels={list.map((s) => ({ id: s.id, name: s.name, panel: <CodeBlock label={terminal(2)} terminal={2} lang="shell" code={s.test} {...copy} /> }))} />

			<h2>{t.nextTitle}</h2>
			<ul>
				{Object.entries(t.next).map(([slug, text]) => (
					<li key={slug}>
						{page(`examples/${slug}`, all.examples.items[slug]?.title ?? slug)}: <InlineCode text={text} />
					</li>
				))}
				<li>
					<Fill text={t.streams} values={Object.fromEntries(list.map((s) => [s.id, <a href={sourceUrl(s.streams)}>{s.name}</a>]))} />
				</li>
				<li>
					{t.apiRef}:{" "}
					{list.map((s, i) => (
						<span key={s.id}>
							{i > 0 && ", "}
							{page(`api/${s.id}`, s.name)}
						</span>
					))}
				</li>
			</ul>
		</div>
	)
}
