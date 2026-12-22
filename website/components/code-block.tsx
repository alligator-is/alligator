"use client"

import { Button } from "@fluentui/react-components"
import { Check, Copy } from "lucide-react"
import { useState } from "react"

/** A black code block with a label and a button that copies the code. */
export function CodeBlock({ label, code }: { label: string; code: string }) {
	const [copied, setCopied] = useState(false)
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(code)
			setCopied(true)
			setTimeout(() => setCopied(false), 2000)
		} catch {
			setCopied(false)
		}
	}
	return (
		<div className="code">
			<div className="code-head">
				<span>{label}</span>
				<Button
					size="small"
					icon={copied ? <Check size="1em" aria-hidden /> : <Copy size="1em" aria-hidden />}
					onClick={copy}
					aria-label={`Copy: ${label}`}
				>
					<span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
				</Button>
			</div>
			<pre tabIndex={0}>
				<code>{code}</code>
			</pre>
		</div>
	)
}
