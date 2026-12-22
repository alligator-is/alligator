"use client"

import { createDOMRenderer, FluentProvider, RendererProvider, renderToStyleElements, SSRProvider } from "@fluentui/react-components"
import { useServerInsertedHTML } from "next/navigation"
import { useRef, useState, type ReactNode } from "react"
import { THEME } from "@/lib/theme"
import { STYLE_HOOKS } from "./fluent-hooks"

/**
 * Fluent UI with the site's theme. The styles of Fluent components are rendered at build time
 * into the page's head, so a page never shows unstyled first.
 */
export function Providers({ children }: { children: ReactNode }) {
	const [renderer] = useState(() => createDOMRenderer())
	const inserted = useRef(false)
	useServerInsertedHTML(() => {
		if (inserted.current) return null
		inserted.current = true
		return <>{renderToStyleElements(renderer)}</>
	})
	return (
		<RendererProvider renderer={renderer}>
			<SSRProvider>
				<FluentProvider theme={THEME} customStyleHooks_unstable={STYLE_HOOKS} className="fluent-root">
					{children}
				</FluentProvider>
			</SSRProvider>
		</RendererProvider>
	)
}
