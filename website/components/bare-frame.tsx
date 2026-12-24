import type { ReactNode } from "react"

/**
 * The document of the few pages that are online while the site is only a preview (`/`, `/go/`,
 * 404): no header and no footer, so they link nowhere into the site.
 */
export function BareFrame({ lang, children }: { lang: string; children: ReactNode }) {
	return (
		<html lang={lang}>
			<body>
				<main id="main" className="page">
					{children}
				</main>
			</body>
		</html>
	)
}
