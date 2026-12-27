import "@fontsource/source-code-pro/400.css"
import "@fontsource/source-code-pro/600.css"
import "@/styles/base.css"
import "@/styles/frame.css"
import "@/styles/blocks.css"
import "@/styles/prose.css"
import "@/styles/spec.css"
import "@/styles/sequence.css"
import "@/styles/bytes.css"
import "@/styles/cddl.css"
import "@/styles/highlight.css"
import "@/styles/api.css"
import "@/styles/guides.css"
import "@/styles/cli.css"
import "@/styles/measurements.css"
import type { Metadata } from "next"
import type { ReactNode } from "react"
import { dict } from "@/lib/i18n"
import { preview } from "@/lib/legal"
import { SITE_URL } from "@/lib/site"
import { Providers } from "./providers"
import { SiteFooter } from "./site-footer"
import { SiteHeader } from "./site-header"

/** What every page has: address of the site, title pattern, icons; while it is a preview, no indexing. */
export const FRAME_META: Metadata = {
	metadataBase: new URL(SITE_URL),
	title: { default: "Alligator", template: "%s – Alligator" },
	icons: {
		icon: [
			{ url: "/brand/icon-32.png", sizes: "32x32", type: "image/png" },
			{ url: "/brand/icon-64.png", sizes: "64x64", type: "image/png" },
		],
		apple: { url: "/brand/apple-touch-icon.png", sizes: "256x256" },
	},
	...(preview() ? { robots: { index: false, follow: false } } : {}),
}

type Props = { lang: string; children: ReactNode; langLinks?: "page" | "home" }

/** The whole document in one language: header, page, footer. Each root layout uses it. */
export function SiteFrame({ lang, children, langLinks }: Props) {
	return (
		<html lang={lang}>
			<body>
				<Providers>
					<a className="skip" href="#main">
						{dict(lang).skip}
					</a>
					{preview() ? <p className="preview-bar">{dict(lang).preview}</p> : null}
					<SiteHeader lang={lang} langLinks={langLinks} />
					<main id="main" className="page" tabIndex={-1}>
						{children}
					</main>
					<SiteFooter lang={lang} />
				</Providers>
			</body>
		</html>
	)
}
