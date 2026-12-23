import Link from "next/link"
import { dict, LANGS } from "@/lib/i18n"
import { LANG_NAMES } from "@/lib/langs"
import { LangMenu } from "./lang-menu"
import { NavLinks } from "./nav-links"
import { RepoLink } from "./repo-link"

/** The sticky bar: app icon and name on the left, then the main navigation, the language and GitHub. */
export function SiteHeader({ lang, langLinks }: { lang: string; langLinks?: "page" | "home" }) {
	const t = dict(lang).nav
	const items = (["start", "spec", "api", "examples", "app", "downloads"] as const).map((id) => ({ id, label: t[id] }))
	const langs = LANGS.map((l) => ({ code: l, name: LANG_NAMES[l] ?? l }))
	return (
		<header className="site-header">
			<div className="bar">
				<Link href={`/${lang}/`} className="logo">
					<img src="/brand/icon-64.png" width={32} height={32} alt="" />
					<span>Alligator</span>
				</Link>
				<NavLinks lang={lang} label={t.main} items={items} />
				<LangMenu lang={lang} label={t.language} langs={langs} links={langLinks} />
				<RepoLink label={t.repo} />
			</div>
		</header>
	)
}
