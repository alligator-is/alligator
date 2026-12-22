import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { I18nServiceIdentity, SettingsServiceIdentity, type II18nService, type ISettingsService, type Lang, type LangChoice } from "../core/identities.ts"
import { TEXTS } from "../texts.ts"

const LANG_KEY = "lang"

/** The languages of the app, in the order of the settings. */
export const LANGS: readonly Lang[] = ["de", "de-CH", "en", "fr", "it", "es"]

/** Each language under its own name, so it is found whatever language is shown. */
export const LANG_NAMES: Record<Lang, string> = { "de": "Deutsch", "de-CH": "Deutsch (Schweiz)", "en": "English", "fr": "Français", "it": "Italiano", "es": "Español" }

/**
 * Languages that use the texts of another one with their own spelling. Swiss Standard German writes
 * "ss" for "ß" and quotes with «…» and ‹…› instead of „…“ and ‚…‘.
 */
const VARIANTS: Partial<Record<Lang, { base: Lang, spell: (text: string) => string }>> = {
	"de-CH": { base: "de", spell: swissSpelling },
}

/** Where a language has no text for a key, the English one is shown. */
const FALLBACK: Lang = "en"

/** German text in Swiss spelling. */
export function swissSpelling(text: string): string {
	return text
		.replace(/ß/g, "ss").replace(/ẞ/g, "SS")
		.replace(/„([^“„]*)“/g, "«$1»").replace(/‚([^‘‚]*)‘/g, "‹$1›")
}

/**
 * The app's language for a system locale: Swiss and Liechtenstein German → `de-CH`, other German → `de`,
 * another language of the app by its primary subtag, otherwise English (like `detect_lang` of the command).
 */
export function langOf(locale: string | undefined): Lang {
	const l = (locale ?? "").toLowerCase()
	const primary = l.split("-")[0]
	if (primary === "de") return /^de-(ch|li)(-|$)/.test(l) ? "de-CH" : "de"
	return LANGS.find((x) => x === primary) ?? "en"
}

/** Replaces `{name}` in `text` with `params.name`. */
export function fill(text: string, params: Record<string, string | number> = {}): string {
	return text.replace(/\{(\w+)\}/g, (all, name: string) => name in params ? String(params[name]) : all)
}

/** The stored choice; anything else (nothing stored, an old or broken value) means `system`. */
export function choiceOf(stored: unknown): LangChoice {
	return typeof stored === "string" && (LANGS as readonly string[]).includes(stored) ? stored as Lang : "system"
}

/**
 * Texts of the app. The user chooses a language or `system` (the default); `system` is the language of
 * `system` at the start (the WebView's, i.e. the Windows display language). Setting `lang` directly
 * (e.g. the palette's toggle) counts as choosing that language. A missing text comes from the base of a
 * variant (in its spelling), then in English, then the key itself.
 */
export function createI18nService(settings: ISettingsService | undefined, system: Lang): II18nService {
	const choice = createStore<LangChoice>(choiceOf(settings?.get<unknown>(LANG_KEY, undefined)))
	const resolve = (c: LangChoice): Lang => c === "system" ? system : c
	const lang = createStore<Lang>(resolve(choice.get()))
	let following = false
	choice.subscribe(() => {
		const c = choice.get()
		if (c === "system") settings?.remove(LANG_KEY)
		else settings?.set(LANG_KEY, c)
		following = true
		try { lang.set(resolve(c)) } finally { following = false }
	})
	lang.subscribe(() => { if (!following) choice.set(lang.get()) })
	const layers: Partial<Record<Lang, Record<string, string>>>[] = [TEXTS]
	const find = (l: Lang, key: string): string | undefined => {
		for (let i = layers.length - 1; i >= 0; i--) {
			const text = layers[i]?.[l]?.[key]
			if (text !== undefined) return text
		}
		return undefined
	}
	const lookup = (l: Lang, key: string): string | undefined => {
		const own = find(l, key)
		if (own !== undefined) return own
		const variant = VARIANTS[l]
		const base = variant ? find(variant.base, key) : undefined
		return variant && base !== undefined ? variant.spell(base) : undefined
	}
	return {
		lang,
		choice,
		system,
		t(key, params) {
			const text = lookup(lang.get(), key) ?? find(FALLBACK, key)
			return text === undefined ? key : fill(text, params)
		},
		addTexts(texts): IDisposable {
			layers.push(texts)
			return { dispose: () => { const i = layers.indexOf(texts); if (i > 0) layers.splice(i, 1) } }
		},
	}
}

export const i18nServiceDefinition = (initial: Lang) => defineService({
	friendlyName: "I18n",
	produces: [I18nServiceIdentity],
	optional: [SettingsServiceIdentity],
	factory: (settings) => createI18nService(settings, initial),
})
