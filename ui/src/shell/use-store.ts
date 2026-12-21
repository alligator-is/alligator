// Shell pattern of the app (PLANUNG 9.3b).
import { createContext, useContext, useSyncExternalStore } from "react"
import type { ReadonlyStore } from "../core/store.ts"
import type { Identity, ServiceContainer } from "../core/service-container.ts"

/** Subscribes a component to a store (re-renders only when that store changes). */
export function useStore<T>(store: ReadonlyStore<T>): T {
	return useSyncExternalStore(store.subscribe, store.get, store.get)
}

/** Provides the app's service container to the components below. */
export const ServiceContainerContext = createContext<ServiceContainer | null>(null)

/** The surrounding service container; throws outside of one. */
export function useServiceContainer(): ServiceContainer {
	const container = useContext(ServiceContainerContext)
	if (!container) throw new Error("useServiceContainer() needs a ServiceContainerContext above")
	return container
}

/** A service from the surrounding container; `undefined` while it isn't running (re-renders when it starts/stops). */
export function useOptionalService<T>(identity: Identity<T>): T | undefined {
	const container = useServiceContainer()
	return useSyncExternalStore(container.subscribe, () => container.get(identity), () => container.get(identity))
}

/** A service from the surrounding container; throws when it isn't running. */
export function useService<T>(identity: Identity<T>): T {
	const service = useOptionalService(identity)
	if (service === undefined) throw new Error(`service ${identity.description} is not available`)
	return service
}
