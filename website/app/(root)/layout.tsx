import type { Metadata, Viewport } from "next"
import type { ReactNode } from "react"
import { FRAME_META, SiteFrame } from "@/components/site-frame"
import { FALLBACK } from "@/lib/i18n"

export const metadata: Metadata = FRAME_META

export const viewport: Viewport = { themeColor: "#0d1812", colorScheme: "dark" }

/** Pages outside the languages: the start address `/`, which picks a language, and `/go/`. */
export default function RootLayout({ children }: { children: ReactNode }) {
	return <SiteFrame lang={FALLBACK}>{children}</SiteFrame>
}
