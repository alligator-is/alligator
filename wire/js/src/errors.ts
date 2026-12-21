/** Fehler der Bibliothek: ein normales `Error` mit maschinenlesbarem `code`. */
export type WireError = Error & { code: string };

/** Erzeugt einen {@link WireError}. */
export function wireError(code: string, message: string): WireError {
	return Object.assign(new Error(message), { code });
}

/** Prüft, ob `e` ein {@link WireError} ist, optional mit einem bestimmten `code`. */
export function isWireError(e: unknown, code?: string): e is WireError {
	return e instanceof Error && typeof (e as WireError).code === "string" && (code === undefined || (e as WireError).code === code);
}
