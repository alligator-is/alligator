/** Names of the languages in their own language. */
export const LANG_NAMES: Record<string, string> = {
	de: "Deutsch",
	en: "English",
	fr: "Français",
	it: "Italiano",
	es: "Español",
}

/** Texts of the help pages that the app does not have. */
type SiteTexts = {
	/** Placeholder where a picture of the app will go, as long as a guide has none. */
	screenshot: string
	/** A step that leads to a workspace of the app; `{name}` is its name. */
	inApp: string
	allGuides: string
	/** What the help pages are about. */
	about: string
}

const SITE: Record<string, SiteTexts> = {
	de: {
		screenshot: "Bildschirmfoto folgt",
		inApp: "In der App: {name}",
		allGuides: "Alle Anleitungen",
		about: "Anleitungen für die Desktop-App von Alligator.",
	},
	en: {
		screenshot: "Screenshot to follow",
		inApp: "In the app: {name}",
		allGuides: "All guides",
		about: "Guides for the Alligator desktop app.",
	},
	fr: {
		screenshot: "Capture d’écran à venir",
		inApp: "Dans l’app\u00a0: {name}",
		allGuides: "Tous les guides",
		about: "Guides pour l’application de bureau Alligator.",
	},
	it: {
		screenshot: "Screenshot in arrivo",
		inApp: "Nell’app: {name}",
		allGuides: "Tutte le guide",
		about: "Guide per l’app desktop di Alligator.",
	},
	es: {
		screenshot: "Captura de pantalla próximamente",
		inApp: "En la app: {name}",
		allGuides: "Todas las guías",
		about: "Guías para la aplicación de escritorio de Alligator.",
	},
}

export function siteText(lang: string, key: keyof SiteTexts, values: Record<string, string> = {}): string {
	const text = (SITE[lang] ?? SITE.en!)[key]
	return text.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? `{${k}}`)
}
