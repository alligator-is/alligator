/**
 * Writes the guides as text pages into `docs/en/` and `docs/de/`, so they can be read on GitHub:
 * `start.md`, one file per tutorial and a table of contents. The texts, code and outputs are those
 * of the website (`lib/start.ts`, `lib/examples.ts`, `lib/i18n/`, `content/`); nothing is written
 * twice. Links go to files of the repository, never to pages of the website.
 *
 *   node scripts/docs.ts           writes docs/ again
 *   node scripts/docs.ts --check   says which pages no longer match their sources (exit code 1)
 *
 * Needs no npm packages.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const website = join(dirname(fileURLToPath(import.meta.url)), "..")
const repo = join(website, "..")
process.chdir(website) // the sources read their files from there

// `lib/` imports without the file extension, as Next.js wants it.
registerHooks({
	resolve(specifier, context, next) {
		if (/^\.\.?\//.test(specifier) && context.parentURL && !/\.[a-z]+$/.test(specifier)) {
			for (const end of [".ts", "/index.ts"]) if (existsSync(fileURLToPath(new URL(specifier + end, context.parentURL)))) return next(specifier + end, context)
		}
		return next(specifier, context)
	},
})
const { valueText } = await import("../lib/measurements.ts")
const { EXAMPLES, findExample, GET, GITIGNORE, GROUPS, inOrder } = await import("../lib/examples.ts")
const { services, STEPS } = await import("../lib/start.ts")
const { dict, fill } = await import("../lib/i18n/index.ts")
const { langOf } = await import("../lib/code.ts")
const { REPO } = await import("../lib/site.ts")
const { APP_RELEASE, BINSTALL, BINSTALL_CLI, READY_MADE } = await import("../lib/install.ts")
const { slug: anchorOf } = await import("../lib/slug.ts")
const { sketchHtml, sequenceHtml } = await import("../lib/sequence.ts")
const { sketchOf, sketchText } = await import("../lib/sketch.ts")
type Example = (typeof EXAMPLES)[number]
type Step = Example["steps"][number]
type Dict = ReturnType<typeof dict>

/** The languages of the text pages, with the words only they need. */
const LANGUAGES = {
	en: { other: "de", otherName: "Deutsch", spec: "spec/SPEC.en.md", note: "This page is made from the sources of the website by `node website/scripts/docs.ts`: change it there." },
	de: { other: "en", otherName: "English", spec: "spec/SPEC.md", note: "Diese Seite erzeugt `node website/scripts/docs.ts` aus den Quellen der Website: dort ändern." },
} as const
type Lang = keyof typeof LANGUAGES

/** Text of the site as Markdown: code and bold are written the same way, `<` would start HTML. */
const inline = (text: string) =>
	text
		.split(/(`[^`]*`)/g)
		.map((part, i) => (i % 2 ? part : part.replace(/</g, "&lt;").replace(/(?<!\*)\*(?!\*)/g, "\\*")))
		.join("")

/** A block of code; the label above it says the terminal or the file. */
function block(label: string, text: string, lang = ""): string {
	const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length))
	const fence = "`".repeat(longest + 1)
	return `${label}:\n\n${fence}${lang}\n${text.replace(/\n+$/, "")}\n${fence}`
}
const fenceLang = (file: string) => ({ ts: "ts", go: "go", rust: "rust", yaml: "yaml", json: "json", datalog: "prolog", shell: "sh" })[langOf(file) ?? "shell"] ?? ""
const fileBlock = (file: string, text: string) => block(`\`${file}\``, text, langOf(file) ? fenceLang(file) : "")

/** A link from `docs/<lang>/` to a file of the repository, which must exist. */
function repoLink(path: string, name = `\`${path}\``): string {
	if (!existsSync(join(repo, path))) throw new Error(`docs: no ${path} in the repository`)
	return `[${name}](../../${path})`
}

/** A link to a section of the specification; the translation lacks sections that are newer than it. */
function specLink(number: string, lang: Lang): string {
	for (const file of [LANGUAGES[lang].spec, "spec/SPEC.md"]) {
		const heading = readFileSync(join(repo, file), "utf8").split("\n").find((l) => /^#{2,3} /.test(l) && [`${number} `, `${number}. `].some((n) => l.replace(/^#+ /, "").startsWith(n)))
		if (heading) return `[SPEC ${heading.replace(/^#+ /, "")}](../../${file}#${anchorOf(heading.replace(/^#+ /, ""))})`
	}
	throw new Error(`docs: no section ${number} in the specification`)
}

const head = (lang: Lang, file: string) => [`<!-- ${LANGUAGES[lang].note} -->`, `[${LANGUAGES[lang].otherName}](../${LANGUAGES[lang].other}/${file})`]

/** A page from its blocks, with one empty line between them. */
const page = (blocks: Array<string | undefined | false>) => `${blocks.filter(Boolean).join("\n\n")}\n`
const list = (items: string[]) => items.map((i) => `- ${i}`).join("\n")

function terms(e: Example, where: string, t: Dict["examples"]): string | undefined {
	const names = e.terms[where]
	if (!names?.length) return undefined
	const title = fill(t.termsLabel, { terms: names.map((k) => t.terms[k].name).join(", ") })
	return `<details>\n<summary>${title}</summary>\n\n${list(names.map((k) => `**${t.terms[k].name}**: ${inline(t.terms[k].text)}`))}\n\n</details>`
}

/**
 * The sketch as text. Read back it must be the one of the website; only a side that every arrow
 * passes (a load balancer) cannot be read back, its lifeline is never drawn.
 */
function sketch(e: Example, lang: Lang): string {
	const where = `${e.slug} in ${lang}`
	const s = sketchOf(e, dict(lang).examples.items[e.slug]!, where)
	const text = sketchText(s)
	const ends = new Set(s.rows.flatMap((r) => ("break" in r ? [] : r.arrows.flatMap((x) => [x.from, x.to]))))
	if (ends.size === s.sides.length && sequenceHtml(text) !== sketchHtml(s)) throw new Error(`docs: the sketch of ${where} reads differently as text`)
	return `\`\`\`text\n${text}\n\`\`\``
}

/** Measurements as tables, what the website draws as bars: a line for each panel and language. */
function charts(e: Example, lang: Lang): string[] {
	const t = dict(lang).examples
	const words = t.items[e.slug]?.charts
	if (words?.length !== e.measured?.charts.length) throw new Error(`docs: ${e.slug} in ${lang}: texts and charts do not match`)
	if (!e.measured || !words) return []
	const { columns, panels, charts: all } = e.measured
	const table = (chart: (typeof all)[number], unit: string) =>
		[
			`| | ${columns.join(" | ")} |`,
			`|---|${"---:|".repeat(columns.length)}`,
			...Object.entries(panels).flatMap(([id, name]) =>
				chart[id]!.map(([language, ...values]) => `| ${[t.items[e.slug]!.panels, name].filter(Boolean).join(" ")}, ${language} | ${columns.map((_, i) => (values[i] === undefined ? "–" : valueText(values[i], unit, lang))).join(" | ")} |`),
			),
		].join("\n")
	return [`## ${t.charts}`, ...all.flatMap((c, i) => [`### ${words[i]!.title}`, inline(words[i]!.text), table(c, words[i]!.unit)])]
}

/** One tutorial: goal, sketch, what it needs, its steps, how to test it, how to stop, what next. */
function tutorial(e: Example, lang: Lang): string {
	const t = dict(lang).examples
	const text = t.items[e.slug]
	if (!text || text.steps.length !== e.steps.length || text.test.length !== e.test.length) throw new Error(`docs: ${e.slug} in ${lang}: texts and steps do not match`)
	const step = (s: Step, words: { title: string; text: string }, title: string, id: string) => [
		`### ${title}`,
		words.text && inline(words.text),
		terms(e, id, t),
		...(s.code ?? []).map((c) => (c.file ? fileBlock(c.file, c.text) : block([c.terminal ? fill(t.terminal, { n: c.terminal }) : "Shell", c.shell].filter(Boolean).join(" · "), c.text, c.shell === "PowerShell" ? "powershell" : "sh"))),
		s.output && block(t.output, s.output, "text"),
	]
	const order = inOrder()
	const at = order.indexOf(e)
	const pager = ([["prev", order[at - 1]], ["next", order[at + 1]]] as const).flatMap(([way, other]) => (other ? [`${t[way]}: [${t.items[other.slug]!.title}](${other.slug}.md)`] : []))
	return page([
		...head(lang, `${e.slug}.md`),
		`# ${text.title}`,
		inline(text.intro),
		terms(e, "intro", t),
		`**${t.goal}:** ${inline(text.goal)}`,
		...charts(e, lang),
		`## ${t.sketchTitle}`,
		t.sketchText,
		sketch(e, lang),
		`## ${t.need}`,
		list(text.needs.map(inline)),
		...e.needs.flatMap((n) => [inline(t.needs[n]), GET[n] && block("Shell", GET[n], "sh")]),
		`**${t.tipsTitle}:**`,
		list(t.tips.map(inline)),
		`## ${t.steps}`,
		...e.steps.flatMap((s, i) => step(s, text.steps[i]!, `${i + 1}. ${text.steps[i]!.title}`, `step-${i + 1}`)),
		`## ${t.test}`,
		...e.test.flatMap((s, i) => step(s, text.test[i]!, text.test[i]!.title, `test-${i + 1}`)),
		`## ${t.stop}`,
		inline(t.stopText),
		block("`.gitignore`", GITIGNORE),
		`## ${t.readOn}`,
		list([...e.spec.map((n) => specLink(n, lang)), ...e.files.map((f) => `${t.inRepo} ${repoLink(f)}`)]),
		pager.join(" · "),
		`[${t.all}](README.md)`,
	])
}

/** "Get started", with the three languages one after another where the website has tabs. */
function start(lang: Lang): string {
	const all = dict(lang)
	const t = all.start
	const code = services()
	const terminal = (n: number, text: string) => block(fill(all.examples.terminal, { n }), text, "sh")
	const output = (text: string) => block(t.output, text, "text")
	const downloads = `[${all.downloads.release}](${APP_RELEASE})`
	const readme = { ts: "js/README.md", go: "go", rust: "rust/README.md" }
	return page([
		...head(lang, "start.md"),
		`# ${t.title}`,
		t.lead,
		list(t.words.map(inline)),
		`## ${t.installTitle}`,
		fill(inline(t.installText), { cmd: "`alligator`" }),
		block("Shell", STEPS.cli, "sh"),
		...(READY_MADE ? [fill(inline(t.installBinstall), { tool: `[cargo-binstall](${BINSTALL})` }), block("Shell", BINSTALL_CLI, "sh")] : []),
		fill(inline(t.installReady), { downloads }),
		inline(t.alpha),
		inline(t.tools),
		`## ${t.projectTitle}`,
		inline(t.projectText),
		terminal(1, STEPS.project),
		inline(t.projectRoot),
		`## ${t.serviceTitle}`,
		inline(t.serviceText),
		...code.flatMap((s) => [`### ${s.name}`, terminal(1, s.create), inline(t.codeText), fileBlock(s.file, s.code)]),
		`### ${t.files}`,
		inline(t.treeText),
		block(t.files, STEPS.tree, "text"),
		`## ${t.runTitle}`,
		inline(t.runText),
		terminal(1, STEPS.run),
		output(STEPS.running),
		inline(t.runKey),
		`## ${t.callTitle}`,
		inline(t.callText),
		terminal(2, STEPS.call),
		output(STEPS.callOutput),
		inline(t.connectText),
		terminal(2, STEPS.connect),
		inline(t.wrongText),
		terminal(2, STEPS.wrong),
		output(STEPS.wrongOutput),
		`### ${t.appTitle}`,
		fill(inline(t.appNote), { downloads }),
		t.appSteps.map((s, i) => `${i + 1}. ${inline(s)}`).join("\n"),
		`## ${t.addTitle}`,
		inline(t.addText),
		...code.map((s) => fileBlock(s.file, s.add)),
		inline(t.addSaved),
		block(fill(all.examples.terminal, { n: 1 }), STEPS.restarted, "text"),
		terminal(2, STEPS.callAdded),
		output(STEPS.callAddedOutput),
		inline(t.idText),
		`## ${t.testTitle}`,
		inline(t.testText),
		...code.map((s) => block(`${s.name}, ${fill(all.examples.terminal, { n: 2 })}`, s.test, "sh")),
		`## ${t.nextTitle}`,
		list([
			...Object.entries(t.next).map(([slug, text]) => {
				if (!findExample(slug)) throw new Error(`docs: no tutorial ${slug}`)
				return `[${all.examples.items[slug]!.title}](${slug}.md): ${inline(text)}`
			}),
			fill(inline(t.streams), Object.fromEntries(code.map((s) => [s.id, repoLink(s.streams, s.name)]))),
			`${t.apiRef}: ${code.map((s) => repoLink(readme[s.id], s.name)).join(", ")}`,
		]),
		`[${all.examples.all}](README.md)`,
	])
}

/** The table of contents of a language, which GitHub shows for the folder. */
function contents(lang: Lang): string {
	const all = dict(lang)
	const t = all.examples
	return page([
		...head(lang, "README.md"),
		`# ${t.title}`,
		t.lead,
		`**[${all.start.title}](start.md)**: ${all.start.lead}`,
		...GROUPS.flatMap((g) => [`## ${t.groups[g].title}`, inline(t.groups[g].text), list(EXAMPLES.filter((e) => e.group === g).map((e) => `[${t.items[e.slug]!.title}](${e.slug}.md): ${inline(t.items[e.slug]!.summary)}`))]),
	])
}

const pages = new Map<string, string>()
pages.set("README.md", page([`<!-- ${LANGUAGES.en.note} -->`, "# Guides", ...(["en", "de"] as const).map((l) => `**[${l === "en" ? "English" : "Deutsch"}](${l}/README.md)**: ${dict(l).examples.lead}`)]))
for (const lang of Object.keys(LANGUAGES) as Lang[]) {
	pages.set(`${lang}/README.md`, contents(lang))
	pages.set(`${lang}/start.md`, start(lang))
	for (const e of EXAMPLES) pages.set(`${lang}/${e.slug}.md`, tutorial(e, lang))
}

const docs = join(repo, "docs")
const there = existsSync(docs) ? readdirSync(docs, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name).slice(docs.length + 1).replaceAll("\\", "/")) : []
const old = there.filter((f) => !pages.has(f) && Object.values(LANGUAGES).some((l) => readFileSync(join(docs, f), "utf8").startsWith(`<!-- ${l.note}`)))
const differs = [...pages].filter(([name, text]) => !there.includes(name) || readFileSync(join(docs, name), "utf8").replaceAll("\r\n", "\n") !== text).map(([name]) => name)
if (process.argv.includes("--check")) {
	for (const name of differs) console.error(`docs/${name} does not match its sources`)
	for (const name of old) console.error(`docs/${name} has no source`)
	if (differs.length || old.length) {
		console.error("docs: run `node website/scripts/docs.ts` and check the changes in")
		process.exit(1)
	}
	console.log(`docs: ${pages.size} pages match their sources`)
} else {
	for (const name of differs) {
		mkdirSync(dirname(join(docs, name)), { recursive: true })
		writeFileSync(join(docs, name), pages.get(name)!)
	}
	for (const name of old) rmSync(join(docs, name))
	console.log(`docs: ${pages.size} pages, ${differs.length} written, ${old.length} removed`)
}
