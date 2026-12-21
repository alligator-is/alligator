// Shell pattern of the app (PLANUNG 9.3b).
/**
 * Minimal observable value, the state primitive of all services. It fits React's
 * `useSyncExternalStore` (see `shell/use-store.ts`) but has no React dependency, so services work headless.
 */
export type ReadonlyStore<T> = {
	/** The current value. */
	get(): T
	/** Calls `listener` after every change; returns the unsubscribe. */
	subscribe(listener: () => void): () => void
}

/** A {@link ReadonlyStore} that can be changed. */
export type Store<T> = ReadonlyStore<T> & {
	/** Replaces the value (or derives it from the previous one); listeners are only called when it changed. */
	set(next: T | ((previous: T) => T)): void
}

/** Creates a store holding `initial`; `equals` decides whether a `set` is a change (default `Object.is`). */
export function createStore<T>(initial: T, equals: (a: T, b: T) => boolean = Object.is): Store<T> {
	let value = initial
	const listeners = new Set<() => void>()
	return {
		get: () => value,
		set(next) {
			const resolved = typeof next === "function" ? (next as (previous: T) => T)(value) : next
			if (equals(value, resolved)) return
			value = resolved
			for (const listener of [...listeners]) listener()
		},
		subscribe(listener) {
			listeners.add(listener)
			return () => { listeners.delete(listener) }
		},
	}
}

/** Subscribes `listener` to several stores at once; returns one unsubscribe. */
export function subscribeAll(stores: ReadonlyStore<unknown>[], listener: () => void): () => void {
	const offs = stores.map((store) => store.subscribe(listener))
	return () => offs.forEach((off) => off())
}

/** Events without a current value (unlike a {@link Store}). */
export type Emitter<T> = {
	/** Calls `listener` for every emitted value; returns the unsubscribe. */
	on(listener: (value: T) => void): () => void
	/** Calls all listeners with `value`. */
	emit(value: T): void
}

/** Creates an emitter without listeners. */
export function createEmitter<T = void>(): Emitter<T> {
	const listeners = new Set<(value: T) => void>()
	return {
		on(listener) {
			listeners.add(listener)
			return () => { listeners.delete(listener) }
		},
		emit(value) {
			for (const listener of [...listeners]) listener(value)
		},
	}
}
