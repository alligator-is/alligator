/**
 * Passphrases for root files: the length the Rust part demands and a strong suggestion. The app keeps
 * neither; the user copies a suggestion and stores it safely (e.g. in a password manager).
 */

/** At least this many characters for a new root file (checked again in the Rust part). */
export const PASSPHRASE_MIN = 12

/** Letters and digits without look-alikes (0/O, 1/l/I). */
const ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

/**
 * A random passphrase: 5 groups of 5 characters joined by `-` (about 145 bits). Unbiased: bytes at or
 * above the largest multiple of the alphabet size are skipped.
 */
export function generatePassphrase(random: (b: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
	const n = ALPHABET.length
	const limit = 256 - (256 % n)
	const out: string[] = []
	while (out.length < 25) {
		for (const x of random(new Uint8Array(new ArrayBuffer(32)))) {
			if (x < limit && out.length < 25) out.push(ALPHABET[x % n]!)
		}
	}
	return Array.from({ length: 5 }, (_, i) => out.slice(i * 5, i * 5 + 5).join("")).join("-")
}
