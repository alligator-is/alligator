/**
 * The app key of a network (PLANUNG AK), as plain functions: a random one, and whether one can be
 * guessed. The same rules as `alligator` (`rust/src/app_key.rs`).
 */

const B32 = "abcdefghijklmnopqrstuvwxyz234567"
/** Below this a key can be guessed (SPEC 2.5). */
const MIN_CHARS = 20
/** A shorter name is in too many keys by chance. */
const MIN_NAME = 3

/** A fresh app key: 16 random bytes in base32 like a peer ID, 26 characters. Nodes of one network share it (SPEC 11). */
export function randomAppKey(random: (b: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
	let out = "", acc = 0, bits = 0
	for (const b of random(new Uint8Array(new ArrayBuffer(16)))) {
		acc = ((acc << 8) | b) & 0xffff; bits += 8
		while (bits >= 5) { out += B32[(acc >>> (bits - 5)) & 31]; bits -= 5 }
	}
	return out + B32[(acc << (5 - bits)) & 31]
}

/** Why a key can be guessed: too short, or the name of the project, the network or the node is in it. */
export type WeakAppKey = { why: "short" } | { why: "name", name: string }

/** A key as `randomAppKey` makes it: a name in it is chance (PLANUNG AK13). */
const looksRandom = (key: string): boolean => /^[a-z2-7]{26}$/.test(key) && /[2-7]/.test(key)

/** Can this key be guessed (PLANUNG AK8)? `undefined`: no, or there is none yet. It is no error: tests and networks on one computer need no secret. */
export function weakAppKey(key: string, names: string[]): WeakAppKey | undefined {
	if (!key) return undefined
	const name = names.find((n) => [...n].length >= MIN_NAME && key.toLowerCase().includes(n.toLowerCase()))
	if (name && !looksRandom(key)) return { why: "name", name }
	return [...key].length < MIN_CHARS ? { why: "short" } : undefined
}

/** The DHT of a node (`dht` in `admin.status`) reports an app key that can be guessed. */
export const dhtWeakKey = (dht: unknown): boolean => typeof dht === "object" && dht !== null && (dht as { "weak-key"?: unknown })["weak-key"] === true
