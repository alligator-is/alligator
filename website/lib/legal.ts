/**
 * Who runs the site, for the Impressum (§ 18 Abs. 1 MStV) and the privacy page.
 *
 * The data are not in the repository: they come from build variables, locally from
 * `website/.env.local` (not checked in), on GitHub from repository variables of the same
 * names (see `.github/workflows/pages.yml`). Empty fields show as "to follow"; a build on CI
 * without them fails, so the site is never published without an Impressum.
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

/** True while name or address are missing. */
export function operatorMissing(): boolean {
	return !OPERATOR.name || !OPERATOR.street || !OPERATOR.place
}

export const GITHUB_PRIVACY = "https://docs.github.com/de/site-policy/privacy-policies/github-general-privacy-statement"
