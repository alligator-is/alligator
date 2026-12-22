import type { Metadata, Viewport } from "next"
import Link from "next/link"
import { Fill } from "@/components/fill"
import { FRAME_META, SiteFrame } from "@/components/site-frame"
import { dict, FALLBACK, LANGS } from "@/lib/i18n"

export const metadata: Metadata = { ...FRAME_META, title: dict(FALLBACK).notFound.title, robots: { index: false } }

export const viewport: Viewport = { themeColor: "#0d1812", colorScheme: "dark" }

/** Addresses that do not exist (GitHub Pages serves this as 404.html): the message in every language. */
export default function GlobalNotFound() {
	return (
		<SiteFrame lang={FALLBACK} langLinks="home">
			<h1>{dict(FALLBACK).notFound.title}</h1>
			<ul className="not-found">
				{LANGS.map((lang) => {
					const t = dict(lang).notFound
					return (
						<li key={lang} lang={lang}>
							<Fill
								text={t.text}
								values={{
									home: (
										<Link href={`/${lang}/`} hrefLang={lang}>
											{t.home}
										</Link>
									),
								}}
							/>
						</li>
					)
				})}
			</ul>
		</SiteFrame>
	)
}
