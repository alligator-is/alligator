import { createHash } from "node:crypto"

/**
 * The key of a comment in the translations of the API reference: the first 16 hex characters of
 * SHA-256 over its English text, as the site shows it. A translation belongs to exactly that
 * text; once the comment changes in the code, the key changes and the site shows English there
 * until the new text is translated.
 */
export function docKey(doc: string): string {
	return createHash("sha256").update(doc.trim()).digest("hex").slice(0, 16)
}

/** Where the translations of one language and library live, from the folder `website/`. */
export function translationFile(lang: string, code: string): string {
	return `translations/api/${lang}/${code}.json`
}
