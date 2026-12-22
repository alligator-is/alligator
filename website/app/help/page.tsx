import type { Metadata } from "next"
import Link from "next/link"
import { helpText, loadHelp } from "@/lib/help"
import { LANG_NAMES, siteText } from "@/lib/langs"

export const metadata: Metadata = {
	title: "Help",
	description: "Step-by-step guides for the Alligator desktop app.",
}

/** Choose the language of the help. */
export default function HelpLanguages() {
	const { langs } = loadHelp()
	return (
		<>
			<h1>Help</h1>
			<p className="lead">Step-by-step guides for the Alligator desktop app, in the languages of the app.</p>
			<ul className="tiles">
				{langs.map((lang) => (
					<li key={lang} lang={lang}>
						<Link href={`/${lang}/help/`} hrefLang={lang}>
							<span className="tile-title">{LANG_NAMES[lang] ?? lang}</span>
							<span className="tile-text">
								{helpText(lang, "workspace.help")}: {siteText(lang, "about")}
							</span>
						</Link>
					</li>
				))}
			</ul>
		</>
	)
}
