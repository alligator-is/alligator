/** Library error: a plain `Error` with a machine-readable `code`. */
export type AlligatorError = Error & { code: string };

/** Creates an {@link AlligatorError}. */
export function alligatorError(code: string, message: string): AlligatorError {
	return Object.assign(new Error(message), { code });
}

/** Code of a connection setup that failed at the relay (13.3, PLANUNG RF6); the text says why. */
export const RELAY_ERROR = "relay";

/** Checks whether `e` is an {@link AlligatorError}, optionally with a specific `code`. */
export function isAlligatorError(e: unknown, code?: string): e is AlligatorError {
	return e instanceof Error && typeof (e as AlligatorError).code === "string" && (code === undefined || (e as AlligatorError).code === code);
}
