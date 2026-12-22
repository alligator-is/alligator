import { Fragment, type ReactNode } from "react"

/** A text with `{name}` gaps filled by elements, e.g. a link or a piece of code inside a sentence. */
export function Fill({ text, values }: { text: string; values: Record<string, ReactNode> }) {
	const parts = text.split(/\{(\w+)\}/g)
	return (
		<>
			{parts.map((part, i) => (
				<Fragment key={i}>{i % 2 === 1 ? (values[part] ?? `{${part}}`) : part}</Fragment>
			))}
		</>
	)
}
