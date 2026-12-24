import { type CodeLang, codeHtml } from "@/lib/code"
import { CopyButton } from "./copy-button"

type Props = {
	label: string
	code: string
	lang?: CodeLang
	copy?: string
	copied?: string
	/** The terminal the commands run in: each has its own colour, the same on every page. */
	terminal?: number
	/** What a command prints: shown quieter and without a copy button, as nobody types it. */
	output?: boolean
}

/**
 * A code block with a label and a button that copies the code; `copy` and `copied` are the button's
 * words. With `lang` the code is in colour (lib/code.ts), made when the page is built.
 */
export function CodeBlock({ label, code, lang, copy = "Copy", copied = "Copied", terminal, output }: Props) {
	const kind = output ? " code-output" : terminal ? ` code-term code-term-${((terminal - 1) % 4) + 1}` : ""
	return (
		<div className={`code${kind}`}>
			<div className="code-head">
				<span>{label}</span>
				{!output && <CopyButton label={label} code={code} copy={copy} copied={copied} />}
			</div>
			<pre tabIndex={0}>
				<code dangerouslySetInnerHTML={{ __html: codeHtml(code, lang) }} />
			</pre>
		</div>
	)
}
