// Shell pattern of the app (PLANUNG 9.3b).
import { defineService } from "../core/service-container.ts"
import { SettingsServiceIdentity, type ISettingsService } from "../core/identities.ts"

/** Persists settings in localStorage under `prefix`. Storage can be missing or throw (private mode,
 *  blocked site data), so every access falls back silently; `persist: false` keeps settings in memory. */
export function createSettingsService({ prefix = "alligator:", persist = true }: { prefix?: string, persist?: boolean } = {}): ISettingsService {
	const memory = new Map<string, string>()
	const storage = (): Storage | undefined => {
		if (!persist) return undefined
		try {
			return globalThis.localStorage
		} catch {
			return undefined
		}
	}
	const read = (key: string): string | null => {
		try {
			return storage()?.getItem(prefix + key) ?? memory.get(key) ?? null
		} catch {
			return memory.get(key) ?? null
		}
	}
	return {
		get<T>(key: string, fallback: T): T {
			const raw = read(key)
			if (raw === null) return fallback
			try {
				return JSON.parse(raw) as T
			} catch {
				return fallback
			}
		},
		set<T>(key: string, value: T) {
			const raw = JSON.stringify(value)
			memory.set(key, raw)
			try {
				storage()?.setItem(prefix + key, raw)
			} catch {
				// quota or blocked storage: the in-memory copy still serves this session
			}
		},
		remove(key: string) {
			memory.delete(key)
			try {
				storage()?.removeItem(prefix + key)
			} catch {
				// see set()
			}
		},
	}
}

export const settingsServiceDefinition = (options?: Parameters<typeof createSettingsService>[0]) => defineService({
	friendlyName: "Settings",
	produces: [SettingsServiceIdentity],
	factory: () => createSettingsService(options),
})
