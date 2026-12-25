/** The licenses of the software of others in the app (PLANUNG LZ2), from the file in the installer. */
import { defineService } from "../core/service-container.ts"
import { LicenseServiceIdentity, type ILicenseService, type Invoke } from "../core/identities.ts"

export function createLicenseService(invoke: Invoke | undefined): ILicenseService {
	return {
		thirdParty: async () => (await invoke?.<string | null>("third_party_licenses")) ?? undefined,
	}
}

export const licenseServiceDefinition = (invoke: Invoke | undefined) => defineService({
	friendlyName: "License",
	produces: [LicenseServiceIdentity],
	factory: () => createLicenseService(invoke),
})

/** A part of a long text with its number of lines. */
export type TextBlock = { text: string, lines: number }

/**
 * Cuts a long text into blocks of at most `max` lines, so that a view only has to lay out the visible
 * ones; joined with line breaks they are the text again.
 */
export function textBlocks(text: string, max: number): TextBlock[] {
	const lines = text.split("\n")
	const out: TextBlock[] = []
	for (let i = 0; i < lines.length; i += max) {
		const part = lines.slice(i, i + max)
		out.push({ text: part.join("\n"), lines: part.length })
	}
	return out
}
