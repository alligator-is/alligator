import type { Metadata, Viewport } from "next"
import type { ReactNode } from "react"
import { FRAME_META, SiteFrame } from "@/components/site-frame"

export const metadata: Metadata = FRAME_META

export const viewport: Viewport = { themeColor: "#0d1812", colorScheme: "dark" }

/** Impressum and privacy page: German, as German law asks for them. */
export default function LegalLayout({ children }: { children: ReactNode }) {
	return <SiteFrame lang="de">{children}</SiteFrame>
}
