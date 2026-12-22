import { INSTALL } from "@/lib/install"
import { CodeBlock } from "./code-block"

/** The install commands of the libraries and the command, as they will work after the first release. */
export function InstallList() {
	return (
		<ul className="install">
			{INSTALL.map((i) => (
				<li key={i.id}>
					<CodeBlock label={i.label} code={i.command} />
					<p className="install-note">{i.note}</p>
				</li>
			))}
		</ul>
	)
}
