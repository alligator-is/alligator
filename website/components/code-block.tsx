import { type CodeLang, codeHtml } from "@/lib/code"
import { CopyButton } from "./copy-button"

type Props = { label: string; code: string; lang?: CodeLang; copy?: string; copied?: string }

/**
 * A code block with a label and a button that copies the code; `copy` and `copied` are the button's
 * words. With `lang` the code is in colour (lib/code.ts), made when the page is built.
 */
export function CodeBlock({ label, code, lang, copy = "Copy", copied = "Copied" }: Props) {
	return (
		<div className="code">
			<div className="code-head">
				<span>{label}</span>
				<CopyButton label={label} code={code} copy={copy} copied={copied} />
			</div>
			<pre tabIndex={0}>
				<code dangerouslySetInnerHTML={{ __html: codeHtml(code, lang) }} />
			</pre>
		</div>
	)
}
