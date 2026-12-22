import type { Metadata, Viewport } from "next"
import type { ReactNode } from "react"
import { FRAME_META, SiteFrame } from "@/components/site-frame"
import { alternates, dict, LANGS } from "@/lib/i18n"

type Props = { children: ReactNode; params: Promise<{ lang: string }> }

export const dynamicParams = false

export function generateStaticParams() {
	return LANGS.map((lang) => ({ lang }))
}

export async function generateMetadata({ params }: Omit<Props, "children">): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).home
	return {
		...FRAME_META,
		title: { default: t.title, template: "%s – Alligator" },
		description: t.description,
		alternates: alternates(lang, ""),
	}
}

export const viewport: Viewport = { themeColor: "#0d1812", colorScheme: "dark" }

/** The site in one language: every page below `/<lang>/`. */
export default async function LangLayout({ children, params }: Props) {
	const { lang } = await params
	return <SiteFrame lang={lang}>{children}</SiteFrame>
}
