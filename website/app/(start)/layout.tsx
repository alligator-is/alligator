import type { Metadata, Viewport } from "next"
import type { ReactNode } from "react"
import { FRAME_META, SiteFrame } from "@/components/site-frame"
import { FALLBACK } from "@/lib/i18n"
import { preview } from "@/lib/legal"

export const metadata: Metadata = FRAME_META

export const viewport: Viewport = { themeColor: "#0d1812", colorScheme: "dark" }

/**
 * The start address `/`. While the site is only a preview it stands alone, without header and
 * footer, so it links nowhere into the site.
 */
export default function StartLayout({ children }: { children: ReactNode }) {
	if (!preview()) return <SiteFrame lang={FALLBACK}>{children}</SiteFrame>
	return (
		<html lang="de">
			<body>
				<main id="main" className="page">
					{children}
				</main>
			</body>
		</html>
	)
}
