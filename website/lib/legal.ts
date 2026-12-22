/**
 * Who runs the site, for the Impressum (§ 18 Abs. 1 MStV) and the privacy page.
 *
 * The data are never in the repository: they come from build variables, locally from
 * `website/.env.local` (not checked in). Use an address where letters can be served
 * (for example a c/o address of an address service), not a private home address.
 * Until name and address are set, the Impressum and the privacy page are not built
 * and the footer does not link them.
 */
export const OPERATOR = {
	/** Full name. */
	name: process.env.IMPRESSUM_NAME?.trim() ?? "",
	/** Street and number (an address where letters can be served, no PO box). */
	street: process.env.IMPRESSUM_STREET?.trim() ?? "",
	/** Postcode and town. */
	place: process.env.IMPRESSUM_PLACE?.trim() ?? "",
	country: process.env.IMPRESSUM_COUNTRY?.trim() || "Deutschland",
	/** Optional. */
	email: process.env.IMPRESSUM_EMAIL?.trim() ?? "",
}

/** True once name and address are set: then the Impressum and the privacy page are built. */
export function legalPages(): boolean {
	return Boolean(OPERATOR.name && OPERATOR.street && OPERATOR.place)
}

export const GITHUB_PRIVACY = "https://docs.github.com/de/site-policy/privacy-policies/github-general-privacy-statement"
