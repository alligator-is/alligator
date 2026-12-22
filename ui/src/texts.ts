/**
 * Texts of the app, one file per language in `texts/` (like the catalog of the command `alligator`,
 * `messages.rs`). Keys are English; `{name}` is replaced. Error texts `error.<code>` belong to the
 * codes of the Tauri commands (ui/src-tauri/src/lib.rs). Swiss Standard German (`de-CH`) has no file:
 * it is the German text in Swiss spelling (`i18n-service.ts`).
 */
import { DE } from "./texts/de.ts"
import { EN } from "./texts/en.ts"

export const TEXTS: { de: Record<string, string>, en: Record<string, string> } = { de: DE, en: EN }
