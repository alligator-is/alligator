import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { I18nServiceIdentity, SettingsServiceIdentity, type II18nService, type ISettingsService, type Lang } from "../core/identities.ts"
import { TEXTS } from "../texts.ts"

const LANG_KEY = "lang"

/** `de` for German system languages, otherwise `en` (like `detect_lang` of the command `alligator`). */
export function langOf(locale: string | undefined): Lang {
	return locale?.toLowerCase().startsWith("de") ? "de" : "en"
}

/** Replaces `{name}` in `text` with `params.name`. */
export function fill(text: string, params: Record<string, string | number> = {}): string {
	return text.replace(/\{(\w+)\}/g, (all, name: string) => name in params ? String(params[name]) : all)
}

/**
 * Texts in German and English. The language comes from the settings (chosen by the user), else from
 * `initial` (the system language reported by the Rust part, or the browser's).
 */
export function createI18nService(settings: ISettingsService | undefined, initial: Lang): II18nService {
	const lang = createStore<Lang>(settings?.get<Lang | undefined>(LANG_KEY, undefined) ?? initial)
	lang.subscribe(() => settings?.set(LANG_KEY, lang.get()))
	const layers: Partial<Record<Lang, Record<string, string>>>[] = [TEXTS]
	return {
		lang,
		t(key, params) {
			const l = lang.get()
			for (let i = layers.length - 1; i >= 0; i--) {
				const text = layers[i]?.[l]?.[key] ?? undefined
				if (text !== undefined) return fill(text, params)
			}
			return key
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
