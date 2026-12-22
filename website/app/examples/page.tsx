import type { Metadata } from "next"
import Link from "next/link"
import { EXAMPLES } from "@/lib/examples"

export const metadata: Metadata = {
	title: "Examples",
	description: "Tutorials for Alligator: first node, methods in TypeScript, Go and Rust, streams, invitations, load balancing, browser.",
}

export default function Examples() {
	return (
		<>
			<h1>Examples</h1>
			<p className="lead">
				Tutorials from a first node to calls from a browser. They are outlines for now; the full texts follow with the first
				release.
			</p>
			<ul className="tiles">
				{EXAMPLES.map((e) => (
					<li key={e.slug}>
						<Link href={`/examples/${e.slug}/`}>
							<span className="tile-title">{e.title}</span>
							<span className="tile-text">{e.summary}</span>
						</Link>
					</li>
				))}
			</ul>
		</>
	)
}
