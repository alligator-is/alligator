import { Fragment } from "react"

/** A text in which parts between backticks are shown as code, e.g. a command or a file name, and parts between `**` in bold. */
export function InlineCode({ text }: { text: string }) {
	const parts = text.split(/(`[^`]*`|\*\*[^*]+\*\*)/g)
	return (
		<>
			{parts.map((part, i) => {
				if (i % 2 === 0) return <Fragment key={i}>{part}</Fragment>
				return part.startsWith("`") ? <code key={i}>{part.slice(1, -1)}</code> : <strong key={i}>{part.slice(2, -2)}</strong>
			})}
		</>
	)
}
