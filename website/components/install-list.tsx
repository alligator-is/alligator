import { dict } from "@/lib/i18n"
import { INSTALL } from "@/lib/install"
import { CodeBlock } from "./code-block"

/** The install commands of the libraries and the command; `only` picks some of them. */
export function InstallList({ lang, only }: { lang: string; only?: (typeof INSTALL)[number]["id"][] }) {
	const t = dict(lang)
	return (
		<ul className="install">
			{INSTALL.filter((i) => !only || only.includes(i.id)).map((i) => (
				<li key={i.id}>
					<CodeBlock label={t.install[i.id].label} code={i.command} lang="shell" copy={t.code.copy} copied={t.code.copied} />
					<p className="install-note">{t.install[i.id].note}</p>
				</li>
			))}
		</ul>
	)
}
