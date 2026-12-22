"use client"

import { Field, Input } from "@fluentui/react-components"
import { Search } from "lucide-react"

type Props = {
	label: string
	value: string
	onChange: (value: string) => void
	onEnter?: () => void
	placeholder?: string
	/** Language of label and placeholder, if not the page's. */
	lang?: string
}

/** A search field: black block with white bold text, greenyellow while focused. */
export function SearchInput({ label, value, onChange, onEnter, placeholder, lang }: Props) {
	return (
		<Field label={label} lang={lang}>
			<Input
				type="search"
				value={value}
				placeholder={placeholder}
				autoComplete="off"
				spellCheck={false}
				contentBefore={<Search size="1em" aria-hidden />}
				onChange={(_, d) => onChange(d.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && onEnter) {
						e.preventDefault()
						onEnter()
					}
				}}
			/>
		</Field>
	)
}
