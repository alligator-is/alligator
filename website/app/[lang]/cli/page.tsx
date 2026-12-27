import { ListTree } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { Fill } from "@/components/fill"
import { HelpSearch, type GuideItem } from "@/components/help-search"
import { InstallList } from "@/components/install-list"
import { CLI_GUIDES } from "@/lib/cli-guides"
import { fold } from "@/lib/fold"
import { alternates, dict } from "@/lib/i18n"

type Params = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Params): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).cli
	return { title: t.title, description: t.description, alternates: alternates(lang, "cli/") }
}

/** The command `alligator`: where to get it, its guides with a search, and the overview of all its commands. */
export default async function CliIndex({ params }: Params) {
	const { lang } = await params
	const all = dict(lang)
	const t = all.cli
	const items: GuideItem[] = CLI_GUIDES.map((g) => {
		const text = t.items[g.id as keyof typeof t.items]
		return {
			id: g.id,
			title: text.title,
			intro: text.intro,
			foldedTitle: fold(text.title),
			text: fold([text.title, text.intro, ...text.steps, text.tip, ...g.steps.flatMap((s) => s.code?.map((c) => c.text) ?? [])].join(" ")),
		}
	})
	return (
		<div lang={lang} className="prose">
			<h1>{t.title}</h1>
			<p className="lead">{t.lead}</p>
			<p>
				<Fill text={t.get} values={{ downloads: <Link href={`/${lang}/downloads/`}>{all.nav.downloads}</Link> }} />
			</p>
			<InstallList lang={lang} only={["cli"]} />
			<h2>{t.guides}</h2>
			<HelpSearch lang={lang} label={t.search} none={t.none} guides={items} section="cli" />
			<h2 id="commands">{t.overview.title}</h2>
			<p>{t.overview.text}</p>
			<p>
				<Link className="button" href={`/${lang}/cli/commands/`}>
					<ListTree size="1em" aria-hidden />
					{t.overview.title}
				</Link>
			</p>
		</div>
	)
}
