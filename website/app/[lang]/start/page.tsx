import type { Metadata } from "next"
import Link from "next/link"
import { CodeBlock } from "@/components/code-block"
import { Fill } from "@/components/fill"
import { Tabs } from "@/components/tabs"
import { sourceUrl } from "@/lib/api"
import { alternates, dict } from "@/lib/i18n"
import { projects, STEPS } from "@/lib/start"

type Props = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).start
	return { title: t.title, description: t.description, alternates: alternates(lang, "start/") }
}

const NAMES = {
	hello: "hello",
	count: "count",
	cmd: "alligator",
	rootInit: "alligator root init",
	nodeInit: "alligator node init",
	json: "node.json",
	root: "my-net.root",
	rootId: "my-net.root.id",
	seed: "node.seed",
	datalog: "access.datalog",
	folder: "hello",
	second: "second",
	balance: "--balance",
	candidates: "--candidates",
	admin: "admin.*",
	node: "node.*",
}

/** For developers, in five steps: install, network and node, a project per language, try it, a second node. */
export default async function Start({ params }: Props) {
	const { lang } = await params
	const all = dict(lang)
	const t = all.start
	const copy = { copy: all.code.copy, copied: all.code.copied }
	const list = projects()
	const names = Object.fromEntries(Object.entries(NAMES).map(([k, v]) => [k, <code>{v}</code>]))
	const streams = Object.fromEntries(list.map((p) => [p.id, <a href={sourceUrl(p.streams)}>{p.name}</a>]))
	const page = (id: string, label: string) => <Link href={`/${lang}/${id}/`}>{label}</Link>
	const example = (slug: string) => page(`examples/${slug}`, all.examples.items[slug]?.title ?? slug)
	const examples = {
		downloads: page("downloads", all.nav.downloads),
		firstNode: example("first-node"),
		invitations: example("invitations"),
	}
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
			<p>
				<Fill text={t.installText} values={{ ...names, ...examples }} />
			</p>
			<CodeBlock label="Shell" code={STEPS.cli} {...copy} />
			<p>
				<Fill text={t.installApp} values={examples} />
			</p>

			<h2>{t.netTitle}</h2>
			<p>
				<Fill text={t.netText} values={names} />
			</p>
			<CodeBlock label="Shell" code={STEPS.init} {...copy} />
			<p>
				<Fill text={t.netFiles} values={names} />
			</p>

			<h2>{t.projectTitle}</h2>
			<p>
				<Fill text={t.projectText} values={names} />
			</p>
			<Tabs
				label={t.language}
				panels={list.map((p) => ({
					id: p.id,
					name: p.name,
					panel: (
						<>
							<CodeBlock label={t.setup} code={p.setup} {...copy} />
							<CodeBlock label={p.file} code={p.code} {...copy} />
							<CodeBlock label={t.run} code={p.run} {...copy} />
							<p>
								<Link href={`/${lang}/examples/${p.example}/`}>{t.tutorial}</Link> ·{" "}
								<Link href={`/${lang}/api/${p.id}/`}>
									{t.apiRef} ({p.name})
								</Link>
							</p>
						</>
					),
				}))}
			/>
			<p>{t.started}</p>
			<CodeBlock label={t.output} code={STEPS.started} {...copy} />

			<h2>{t.tryTitle}</h2>
			<p>
				<Fill text={t.tryText} values={names} />
			</p>
			<h3>{t.cliTitle}</h3>
			<p>
				<Fill text={t.methodsText} values={names} />
			</p>
			<CodeBlock label="Shell" code={STEPS.methods} {...copy} />
			<CodeBlock label={t.output} code={STEPS.methodsOutput} {...copy} />
			<p>
				<Fill text={t.callText} values={names} />
			</p>
			<CodeBlock label="Shell" code={STEPS.call} {...copy} />
			<CodeBlock label={t.output} code={STEPS.callOutput} {...copy} />
			<h3>{t.appTitle}</h3>
			<ol>
				{t.appSteps.map((s, i) => (
					<li key={i}>
						<Fill text={s} values={names} />
					</li>
				))}
			</ol>

			<h2>{t.secondTitle}</h2>
			<p>
				<Fill text={t.secondText} values={names} />
			</p>
			<CodeBlock label="Shell" code={STEPS.second} {...copy} />
			<p>
				<Fill text={t.secondRun} values={names} />
			</p>
			{list.map((p) => (
				<CodeBlock key={p.id} label={p.name} code={p.runSecond} {...copy} />
			))}
			<p>
				<Fill text={t.balanceText} values={names} />
			</p>
			<CodeBlock label="Shell" code={STEPS.balance} {...copy} />
			<p>
				<Fill text={t.secondApp} values={names} />
			</p>
			<p>
				<Fill text={t.tokensText} values={examples} />
			</p>

			<h2>{t.moreTitle}</h2>
			<p>
				<Fill text={t.streamsText} values={{ ...names, ...streams }} />
			</p>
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
