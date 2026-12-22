import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { I18nServiceIdentity, SettingsServiceIdentity, type II18nService, type ISettingsService, type Lang, type LangChoice } from "../core/identities.ts"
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

/** The stored choice; anything else (nothing stored, an old or broken value) means `system`. */
export function choiceOf(stored: unknown): LangChoice {
	return stored === "de" || stored === "en" ? stored : "system"
}

/**
 * Texts in German and English. The user chooses German, English or `system` (the default); `system`
 * is the language of `system` at the start (the WebView's, i.e. the Windows display language).
 * Setting `lang` directly (e.g. the palette's toggle) counts as choosing that language.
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
	return {
		lang,
		choice,
		system,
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
