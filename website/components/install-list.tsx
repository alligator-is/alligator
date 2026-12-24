import { dict } from "@/lib/i18n"
import { INSTALL } from "@/lib/install"
import { CodeBlock } from "./code-block"

/** The install commands of the libraries and the command, as they will work after the first release. */
export function InstallList({ lang }: { lang: string }) {
	const t = dict(lang)
	return (
		<ul className="install">
			{INSTALL.map((i) => (
				<li key={i.id}>
					<CodeBlock label={t.install[i.id].label} code={i.command} lang="shell" copy={t.code.copy} copied={t.code.copied} />
					<p className="install-note">{t.install[i.id].note}</p>
				</li>
			))}
		</ul>
	)
}
