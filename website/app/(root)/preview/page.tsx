import type { Metadata } from "next"
import { PickLanguage } from "@/components/pick-language"
import { dict, FALLBACK } from "@/lib/i18n"

/** Never indexed: once the site is published, the start address `/` is the way in. */
export const metadata: Metadata = {
	title: { absolute: dict(FALLBACK).home.title },
	alternates: { canonical: "/" },
	robots: { index: false, follow: false },
}

/** The way into the site while it is only a preview (`/` then says that it is being built). */
export default function Preview() {
	return <PickLanguage />
}
