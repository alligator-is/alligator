import type { Metadata } from "next"
import { PickLanguage } from "@/components/pick-language"
import { dict, FALLBACK, LANGS } from "@/lib/i18n"
import { preview } from "@/lib/legal"
import { GO_IMPORT, REPO } from "@/lib/site"

/** The Go vanity import is also served here, so `go get alligator.is/go` can check the root. */
export const metadata: Metadata = {
	title: { absolute: dict(FALLBACK).home.title },
	description: dict(FALLBACK).home.description,
	/** The pages of the languages are offline while the site is only a preview. */
	alternates: preview()
		? { canonical: "/" }
		: { canonical: "/", languages: { ...Object.fromEntries(LANGS.map((l) => [l, `/${l}/`])), "x-default": "/" } },
	other: { "go-import": GO_IMPORT },
}

/** The start address: the way into the site, or while it is only a preview, a note that it is being built. */
export default function Start() {
	if (!preview()) return <PickLanguage />
	return (
		<div className="building">
			<img src="/brand/logo.png" width={128} height={128} alt="" />
			<h1>Alligator</h1>
			<p>Diese Website ist in Bearbeitung.</p>
			<p lang="en">This website is being built.</p>
			<p>
				<a href={REPO}>alligator-is/alligator</a> (GitHub)
			</p>
		</div>
	)
}
