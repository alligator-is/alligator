/**
 * Text for searching: lower case and without accents, like the help of the app
 * (`ui/src/services/help.ts`). For text in NFC the result has the same length, so
 * positions found in it also hold in the original.
 */
export function fold(text: string): string {
	return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
}

/** The words of a query, folded. */
export function words(query: string): string[] {
	return fold(query).split(/\s+/).filter(Boolean)
}
