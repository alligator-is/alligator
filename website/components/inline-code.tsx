import { Fragment } from "react"

/** A text in which parts between backticks are shown as code, e.g. a command or a file name. */
export function InlineCode({ text }: { text: string }) {
	const parts = text.split("`")
	return (
		<>
			{parts.map((part, i) => (
				<Fragment key={i}>{i % 2 === 1 ? <code>{part}</code> : part}</Fragment>
			))}
		</>
	)
}
