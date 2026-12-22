"use client"

import { Button } from "@fluentui/react-components"
import { Check, Copy } from "lucide-react"
import { useState } from "react"

type Props = { label: string; code: string; copy?: string; copied?: string }

/** A code block with a label and a button that copies the code; `copy` and `copied` are the button's words. */
export function CodeBlock({ label, code, copy: copyText = "Copy", copied: copiedText = "Copied" }: Props) {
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
					aria-label={`${copyText}: ${label}`}
				>
					<span aria-live="polite">{copied ? copiedText : copyText}</span>
				</Button>
			</div>
			<pre tabIndex={0}>
				<code>{code}</code>
			</pre>
		</div>
	)
}
