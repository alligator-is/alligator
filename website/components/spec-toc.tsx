import type { SpecSection } from "@/lib/spec"

type Entry = { section: SpecSection; children: SpecSection[] }

/** Level-2 sections with their level-3 sections below them. */
function nest(sections: SpecSection[]): Entry[] {
	const out: Entry[] = []
	for (const s of sections) {
		if (s.depth === 2 || out.length === 0) out.push({ section: s, children: [] })
		else out.at(-1)!.children.push(s)
	}
	return out
}

/** Table of contents: open beside the text on wide screens, folded above it on small ones. */
export function SpecToc({ sections, title, label }: { sections: SpecSection[]; title: string; label: string }) {
	return (
		<details className="toc">
			<summary>{title}</summary>
			<nav aria-label={label}>
				<p className="toc-title">{title}</p>
				<ol lang="de">
					{nest(sections).map(({ section, children }) => (
						<li key={section.id} className="toc-h2">
							<a href={`#${section.id}`}>{section.title}</a>
							{children.length > 0 && (
								<ol>
									{children.map((c) => (
										<li key={c.id}>
											<a href={`#${c.id}`}>{c.title}</a>
										</li>
									))}
								</ol>
							)}
						</li>
					))}
				</ol>
			</nav>
		</details>
	)
}
