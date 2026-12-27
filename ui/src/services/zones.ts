/** Zones a node proves with a token of a master key (SPEC 12.5; PLANUNG ZBB3): what is typed, as groups. */

/** At most this many groups in one token from the dialog. */
export const ZONES_MAX = 8
/** A group name (PLANUNG GZ7). */
const GROUP_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/

/**
 * Zones as typed, separated by commas or spaces: `ch, eu` → `zone:ch`, `zone:eu`. A name with a colon
 * stays as it is (`org:sample`): every group can serve as a zone. `null`: not a name, or too many.
 */
export function zoneGroups(text: string): string[] | null {
	const names = text.split(/[\s,;]+/).filter((x) => x).map((x) => x.includes(":") ? x : `zone:${x}`)
	const groups = [...new Set(names)]
	return groups.length <= ZONES_MAX && groups.every((g) => GROUP_NAME.test(g)) ? groups : null
}
