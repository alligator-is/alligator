import "@fontsource/source-code-pro/300.css"
import "@fontsource/source-code-pro/400.css"
import "@fontsource/source-code-pro/700.css"
import "@/styles/base.css"
import "@/styles/frame.css"
import "@/styles/blocks.css"
import "@/styles/prose.css"
import "@/styles/spec.css"
import type { Metadata, Viewport } from "next"
import type { ReactNode } from "react"
import { Providers } from "@/components/providers"
import { SiteFooter } from "@/components/site-footer"
import { SiteHeader } from "@/components/site-header"
import { SITE_URL } from "@/lib/site"

export const metadata: Metadata = {
	metadataBase: new URL(SITE_URL),
	title: { default: "Alligator – secure peer-to-peer RPC", template: "%s – Alligator" },
	description:
		"Alligator v2: secure peer-to-peer RPC. Nodes offer methods, Biscuit tokens decide who may call what; Noise and ML-KEM; native in TypeScript, Go and Rust.",
	icons: {
		icon: [
			{ url: "/brand/icon-32.png", sizes: "32x32", type: "image/png" },
			{ url: "/brand/icon-64.png", sizes: "64x64", type: "image/png" },
		],
		apple: { url: "/brand/apple-touch-icon.png", sizes: "256x256" },
	},
}

export const viewport: Viewport = { themeColor: "#000000" }

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<body>
				<Providers>
					<a className="skip" href="#main">
						Skip to content
					</a>
					<div className="card">
						<SiteHeader />
						<main id="main" tabIndex={-1}>
							{children}
						</main>
						<SiteFooter />
					</div>
				</Providers>
			</body>
		</html>
	)
}
