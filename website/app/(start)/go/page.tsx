import type { Metadata } from "next"
import { CodeBlock } from "@/components/code-block"
import { preview } from "@/lib/legal"
import { GO_IMPORT, REPO } from "@/lib/site"

/** `go get alligator.is/go` reads this tag: the module lives in the folder go/ of the repository. */
export const metadata: Metadata = {
	title: "Go module alligator.is/go",
	description: "The Go implementation of Alligator v2.",
	other: { "go-import": GO_IMPORT },
}

export default function GoModule() {
	if (preview())
		return (
			<div className="building" lang="en">
				<img src="/brand/logo.png" width={128} height={128} alt="" />
				<h1>alligator.is/go</h1>
				<p>The Go implementation of Alligator v2.</p>
				<p>
					<a href={REPO}>alligator-is/alligator</a> (GitHub)
				</p>
			</div>
		)
	return (
		<>
			<h1>alligator.is/go</h1>
			<p className="lead">The Go implementation of Alligator v2. The package is called alligator.</p>
			<CodeBlock label="Shell" lang="shell" code="go get alligator.is/go" />
			<CodeBlock label="Go" lang="go" code={'import "alligator.is/go" // package alligator'} />
			<p>Available with the first release.</p>
		</>
	)
}
