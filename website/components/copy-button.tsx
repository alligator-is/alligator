"use client"

import { Button } from "@fluentui/react-components"
import { Check, Copy } from "lucide-react"
import { useState } from "react"

type Props = { label: string; code: string; copy: string; copied: string }

/** The button of a code block (components/code-block.tsx) that copies its code; `copy` and `copied` are its words. */
export function CopyButton({ label, code, copy: copyText, copied: copiedText }: Props) {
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
		<Button
			size="small"
			icon={copied ? <Check size="1em" aria-hidden /> : <Copy size="1em" aria-hidden />}
			onClick={copy}
			aria-label={`${copyText}: ${label}`}
		>
			<span aria-live="polite">{copied ? copiedText : copyText}</span>
		</Button>
	)
}
