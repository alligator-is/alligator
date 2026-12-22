/**
 * Who runs the site, for the Impressum (§ 18 Abs. 1 MStV) and the privacy page.
 * Only data the operator gave; never fill in guesses. Empty fields show as "to follow".
 */
export const OPERATOR = {
	/** Full name. */
	name: "",
	/** Street and number (an address where letters can be served, no PO box). */
	street: "",
	/** Postcode and town. */
	place: "",
	country: "Deutschland",
	/** Optional. */
	email: "",
}

/** True while name or address are missing. */
export function operatorMissing(): boolean {
	return !OPERATOR.name || !OPERATOR.street || !OPERATOR.place
}

export const GITHUB_PRIVACY = "https://docs.github.com/de/site-policy/privacy-policies/github-general-privacy-statement"
