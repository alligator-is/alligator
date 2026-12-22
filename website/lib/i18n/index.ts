import type { Metadata } from "next"
import { de } from "./de"
import { en, type Dict } from "./en"
import { es } from "./es"
import { fr } from "./fr"
import { it } from "./it"

export type { Dict }

/** The languages of the site, the same as the app's; each has its pages below `/<lang>/`. */
export const LANGS = ["de", "en", "fr", "it", "es"] as const
export type Lang = (typeof LANGS)[number]

/** Where a browser goes whose languages the site does not have. */
export const FALLBACK: Lang = "en"

const DICTS: Record<Lang, Dict> = { de, en, fr, it, es }

export function isLang(value: string): value is Lang {
	return (LANGS as readonly string[]).includes(value)
}

/** The texts of the site in `lang`. */
export function dict(lang: string): Dict {
	return DICTS[isLang(lang) ? lang : FALLBACK]
}

/** Puts values into the `{name}` gaps of a text. */
export function fill(text: string, values: Record<string, string | number>): string {
	return text.replace(/\{(\w+)\}/g, (gap, name: string) => (name in values ? String(values[name]) : gap))
}

/**
 * Canonical address and the same page in the other languages, for search engines.
 * `path` is the page below `/<lang>/`, e.g. `spec/` or `` for the start page.
 */
export function alternates(lang: string, path: string): Metadata["alternates"] {
	const languages: Record<string, string> = Object.fromEntries(LANGS.map((l) => [l, `/${l}/${path}`]))
	languages["x-default"] = path === "" ? "/" : `/${FALLBACK}/${path}`
	return { canonical: `/${lang}/${path}`, languages }
}
