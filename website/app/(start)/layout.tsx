import type { Metadata, Viewport } from "next"
import type { ReactNode } from "react"
import { BareFrame } from "@/components/bare-frame"
import { FRAME_META, SiteFrame } from "@/components/site-frame"
import { FALLBACK } from "@/lib/i18n"
import { preview } from "@/lib/legal"

export const metadata: Metadata = FRAME_META

export const viewport: Viewport = { themeColor: "#0d1812", colorScheme: "dark" }

/** `/` and `/go/`: the pages that are online even while the site is only a preview. */
export default function StartLayout({ children }: { children: ReactNode }) {
	if (!preview()) return <SiteFrame lang={FALLBACK}>{children}</SiteFrame>
	return <BareFrame lang="de">{children}</BareFrame>
}
