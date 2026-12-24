import type { Metadata, Viewport } from "next"
import Link from "next/link"
import { BareFrame } from "@/components/bare-frame"
import { Fill } from "@/components/fill"
import { FRAME_META, SiteFrame } from "@/components/site-frame"
import { dict, FALLBACK, LANGS } from "@/lib/i18n"
import { preview } from "@/lib/legal"

export const metadata: Metadata = { ...FRAME_META, title: dict(FALLBACK).notFound.title, robots: { index: false } }

export const viewport: Viewport = { themeColor: "#0d1812", colorScheme: "dark" }

/** Addresses that do not exist (GitHub Pages serves this as 404.html): the message in every language. */
export default function GlobalNotFound() {
	if (preview())
		return (
			<BareFrame lang="de">
				<div className="building">
					<img src="/brand/logo.png" width={128} height={128} alt="" />
					<h1>{dict("de").notFound.title}</h1>
					<p lang="en">{dict("en").notFound.title}</p>
					<p>
						<a href="/">alligator.is</a>
					</p>
				</div>
			</BareFrame>
		)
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
