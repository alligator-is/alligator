/**
 * Texts of the app, one file per language in `texts/` (like the catalog of the command `alligator`,
 * `messages.rs`). Keys are English; `{name}` is replaced. Error texts `error.<code>` belong to the
 * codes of the Tauri commands (ui/src-tauri/src/lib.rs). Swiss Standard German (`de-CH`) has no file:
 * it is the German text in Swiss spelling (`i18n-service.ts`). A text missing in a language falls back
 * to English. New texts go into every file.
 */
import type { Lang } from "./core/identities.ts"
import { DE } from "./texts/de.ts"
import { EN } from "./texts/en.ts"
import { ES } from "./texts/es.ts"
import { FR } from "./texts/fr.ts"
import { IT } from "./texts/it.ts"

/** The languages with their own file (all of `Lang` except the spelling variants). */
export type TextLang = Exclude<Lang, "de-CH">

export const TEXTS: Record<TextLang, Record<string, string>> = { de: DE, en: EN, fr: FR, it: IT, es: ES }
