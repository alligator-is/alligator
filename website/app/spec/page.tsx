import type { Metadata } from "next"
import { SpecSearch } from "@/components/spec-search"
import { SpecToc } from "@/components/spec-toc"
import { loadSpec, type SpecSection } from "@/lib/spec"

export const metadata: Metadata = {
	title: "Specification",
	description: "The Alligator v2 protocol specification (German): identity, handshake, calls, rights, management, NAT traversal, privacy.",
}

function Section({ s }: { s: SpecSection }) {
	const Heading = s.depth === 2 ? "h2" : "h3"
	return (
		<section data-spec-section={s.id} data-title={s.title}>
			<Heading id={s.id}>
				<span dangerouslySetInnerHTML={{ __html: s.titleHtml }} />
				<a className="anchor" href={`#${s.id}`} aria-label={`Link to ${s.title}`}>
					#
				</a>
			</Heading>
			<div dangerouslySetInnerHTML={{ __html: s.html }} />
		</section>
	)
}

export default function SpecPage() {
	const spec = loadSpec()
	return (
		<div className="spec wide">
			<aside className="spec-side" aria-label="Search and contents">
				<SpecSearch />
				<SpecToc sections={spec.sections} />
			</aside>
			<article className="prose" lang="de">
				<p className="kicker" lang="en">
					Specification · draft {spec.version} · written in German
				</p>
				<h1>{spec.title}</h1>
				<div className="note" lang="en">
					<p>
						“{spec.title}”, Alligator contributors, licensed under{" "}
						<a href="https://creativecommons.org/licenses/by/4.0/" rel="license">
							CC BY 4.0
						</a>
						. Shown here unchanged, converted from Markdown to HTML. Code examples in it may also be used under MIT OR
						Apache-2.0; the name “Alligator” is not licensed.
					</p>
				</div>
				<div dangerouslySetInnerHTML={{ __html: spec.introHtml }} />
				{spec.sections.map((s) => (
					<Section key={s.id} s={s} />
				))}
			</article>
		</div>
	)
}
