import type { Metadata } from "next"
import { CodeBlock } from "@/components/code-block"
import { GO_IMPORT } from "@/lib/site"

/** `go get alligator.is/go` reads this tag: the module lives in the folder go/ of the repository. */
export const metadata: Metadata = {
	title: "Go module alligator.is/go",
	description: "The Go implementation of Alligator v2.",
	other: { "go-import": GO_IMPORT },
}

export default function GoModule() {
	return (
		<>
			<h1>alligator.is/go</h1>
			<p className="lead">The Go implementation of Alligator v2. The package is called alligator.</p>
			<CodeBlock label="Shell" code="go get alligator.is/go" />
			<CodeBlock label="Go" code={'import "alligator.is/go" // package alligator'} />
			<p>Available with the first release.</p>
		</>
	)
}
