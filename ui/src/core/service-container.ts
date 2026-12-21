// Shell pattern of the app (PLANUNG 9.3b).
/**
 * A small dependency-injection container for the app. Services are plain objects created by factories;
 * they declare which contracts (identities) they produce and consume, and the container instantiates them
 * in dependency order, hands them their dependencies, and disposes them again (dependents first).
 *
 * Compared to a static registry this allows extensions to arrive in any order and at any time:
 * a service whose required dependency isn't registered yet simply waits and starts once it is ("late
 * binding"); removing a service stops its dependents, which restart as soon as a replacement shows up.
 * Optional dependencies are passed as `undefined` when missing; a service is restarted with the real
 * instance when an optional dependency becomes available later.
 *
 * Framework-free on purpose: the whole app can run headless (no React, no UI) on top of it.
 */

/** Something that holds resources until it is disposed. */
export type IDisposable = {
	/** Releases the resources; calling it again does nothing. */
	dispose(): void
}

/** A typed contract token. `T` only exists at the type level; at runtime it's a unique symbol. */
export type Identity<T> = symbol & {
	/** Carries `T` for type inference only; never set. */
	readonly __service?: T
}

/** Creates the identity of a service contract; `name` shows up in diagnostics. */
export function createIdentity<T>(name: string): Identity<T> {
	return Symbol(name) as Identity<T>
}

type AnyIdentity = Identity<unknown>
type ServiceOf<I> = I extends Identity<infer T> ? T : never
type Resolved<C extends readonly AnyIdentity[]> = { [K in keyof C]: ServiceOf<C[K]> }
type ResolvedOptional<C extends readonly AnyIdentity[]> = { [K in keyof C]: ServiceOf<C[K]> | undefined }

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never

/** A service: what it produces and consumes, and the factory that creates it. Write one with {@link defineService}. */
export type ServiceDefinition<
	P extends readonly AnyIdentity[] = readonly AnyIdentity[],
	C extends readonly AnyIdentity[] = readonly AnyIdentity[],
	O extends readonly AnyIdentity[] = readonly AnyIdentity[],
> = {
	/** Human readable name, used in error messages and diagnostics. */
	friendlyName: string
	/** Contracts the returned instance implements. */
	produces?: P
	/** Required dependencies: the service only starts once all of them are available. */
	consumes?: C
	/** Optional dependencies: passed after the required ones, `undefined` while unavailable. */
	optional?: O
	/**
	 * Creates the instance from the required dependencies, followed by the optional ones; it implements all of
	 * `produces`, and its `dispose()` (if any) is called when the service stops.
	 */
	// NoInfer: the identity lists drive inference, never the factory's own signature
	factory: (...deps: NoInfer<[...Resolved<C>, ...ResolvedOptional<O>]>) =>
		NoInfer<[P[number]] extends [never] ? Partial<IDisposable> | void : UnionToIntersection<ServiceOf<P[number]>> & Partial<IDisposable>>
}

/** Type-inferring helper for writing service definitions: the factory's parameters and return type are
 *  checked against `consumes`/`optional`/`produces` (no `as const` needed). The return type is wrapped in
 *  NoInfer so a call site like `addServices(defineService(...))` can't widen the lists. */
export function defineService<
	const P extends readonly AnyIdentity[] = [],
	const C extends readonly AnyIdentity[] = [],
	const O extends readonly AnyIdentity[] = [],
>(definition: ServiceDefinition<P, C, O>): NoInfer<ServiceDefinition<P, C, O>> {
	return definition
}

/** Any service definition, as accepted by `addServices` (type safety comes from `defineService`). */
export type AnyServiceDefinition = {
	/** See {@link ServiceDefinition}. */
	friendlyName: string
	/** See {@link ServiceDefinition}. */
	produces?: readonly symbol[]
	/** See {@link ServiceDefinition}. */
	consumes?: readonly symbol[]
	/** See {@link ServiceDefinition}. */
	optional?: readonly symbol[]
	/** See {@link ServiceDefinition}. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	factory: (...deps: any[]) => unknown
}

/** Holds services and starts/stops them as their dependencies come and go, see {@link createServiceContainer}. */
export type ServiceContainer = IDisposable & {
	/** Name used in error messages. */
	readonly friendlyName: string
	/** The container dependencies are also looked up in, if any. */
	readonly parent: ServiceContainer | undefined
	/** Whether `dispose()` was called. */
	readonly isDisposed: boolean
	/** Registers services; returns a disposable that removes exactly these services again. */
	addServices(...definitions: AnyServiceDefinition[]): IDisposable
	/** The running instance for `identity` (walking up to parent containers), or undefined. */
	get<T>(identity: Identity<T>): T | undefined
	/** Resolves once a running instance for `identity` is available. */
	whenAvailable<T>(identity: Identity<T>): Promise<T>
	/** Friendly names of services that are registered but waiting for a required dependency. */
	readonly pendingServices: string[]
	/** Services whose factory threw, with the error. They are not retried until registered again. */
	readonly failedServices: {
		/** The service's name. */
		friendlyName: string
		/** What its factory threw. */
		error: unknown
	}[]
	/** Called whenever services start or stop (in this container or its parents). */
	subscribe(listener: () => void): () => void
}

type Registration = {
	definition: AnyServiceDefinition
	instance?: unknown
	active: boolean
	/** Optional identities that were available when this service was started. */
	resolvedOptional: Set<symbol>
	/** Registrations (possibly in child containers) that consume this one. */
	dependents: Set<Link>
	error?: unknown
}

/** Container-internal operations other containers of the same tree need (parent/child). */
type Internals = {
	findProvider(identity: symbol): Registration | undefined
	deactivate(registration: Registration): void
	/** One activation pass over this container and its children; returns whether anything changed. */
	activatePass(): boolean
	notify(): void
	children: Set<Internals>
	root(): Internals
	activateTree(): void
	disposeAll(): void
}
type Link = { owner: Internals, registration: Registration }

const internalsOf = new WeakMap<ServiceContainer, Internals>()

/**
 * Creates an empty container; services registered with `addServices` start as soon as their required dependencies
 * run (here or in `parent`). Disposing it stops all its services, dependents first.
 */
export function createServiceContainer(friendlyName: string, parent?: ServiceContainer): ServiceContainer {
	const parentInternals = parent ? internalsOf.get(parent) : undefined
	const registrations: Registration[] = []
	const providers = new Map<symbol, Registration>()
	const listeners = new Set<() => void>()
	let disposed = false
	let activating = false

	const assertAlive = () => {
		if (disposed) throw new Error(`[${friendlyName}] container is disposed`)
	}

	const findProvider = (identity: symbol): Registration | undefined =>
		providers.get(identity) ?? parentInternals?.findProvider(identity)

	const unlink = (registration: Registration, identities: Iterable<symbol>) => {
		for (const identity of identities) {
			const provider = findProvider(identity)
			if (!provider) continue
			for (const link of provider.dependents) if (link.registration === registration) provider.dependents.delete(link)
		}
	}

	const notify = () => {
		for (const listener of [...listeners]) listener()
		for (const child of internals.children) child.notify()
	}

	/** Stops a service and, first, everything depending on it. The registration stays (pending). */
	const deactivate = (registration: Registration) => {
		if (!registration.active) return
		for (const { owner, registration: dependent } of [...registration.dependents]) owner.deactivate(dependent)
		registration.dependents.clear()
		registration.active = false
		unlink(registration, [...(registration.definition.consumes ?? []), ...registration.resolvedOptional])
		registration.resolvedOptional.clear()
		const instance = registration.instance as Partial<IDisposable> | undefined
		registration.instance = undefined
		try {
			instance?.dispose?.()
		} catch (err) {
			console.error(`[${friendlyName}] disposing "${registration.definition.friendlyName}" failed`, err)
		}
		notify()
	}

	const start = (registration: Registration) => {
		const { definition } = registration
		const linked: symbol[] = []
		const link = (identity: symbol) => {
			const provider = findProvider(identity)!
			provider.dependents.add({ owner: internals, registration })
			linked.push(identity)
			return provider.instance
		}
		const required = (definition.consumes ?? []).map(link)
		const optional = (definition.optional ?? []).map((identity: symbol) => {
			if (!findProvider(identity)?.active) return undefined
			registration.resolvedOptional.add(identity)
			return link(identity)
		})
		try {
			const instance = (definition.factory as (...args: unknown[]) => unknown)(...required, ...optional)
			if ((definition.produces ?? []).length > 0 && (instance === undefined || instance === null)) {
				throw new Error(`"${definition.friendlyName}" produces services but its factory returned nothing`)
			}
			registration.instance = instance ?? undefined
			registration.active = true
		} catch (err) {
			// a failing factory must not take the container down: unlink and remember the error
			unlink(registration, linked)
			registration.resolvedOptional.clear()
			registration.error = err
			console.error(`[${friendlyName}] starting "${definition.friendlyName}" failed`, err)
		}
		notify()
	}

	const activateLocal = (): boolean => {
		if (disposed) return false
		let changed = false
		// restart services whose optional dependency became available since they started
		for (const registration of registrations) {
			if (!registration.active) continue
			const late = (registration.definition.optional ?? []).some((identity: symbol) =>
				!registration.resolvedOptional.has(identity) && findProvider(identity)?.active)
			if (late) {
				deactivate(registration)
				changed = true
			}
		}
		const startable = (registration: Registration) => !registration.active && !registration.error &&
			(registration.definition.consumes ?? []).every((identity) => findProvider(identity)?.active)
		// An optional dependency that is registered but still starting: wait for it rather than starting
		// without it and restarting right after (only when nothing else can make progress).
		const waitsForOptional = (registration: Registration) => (registration.definition.optional ?? []).some((identity) => {
			const provider = findProvider(identity)
			return provider && !provider.active && !provider.error
		})
		let progress = true
		while (progress) {
			progress = false
			for (const registration of registrations) {
				if (!startable(registration) || waitsForOptional(registration)) continue
				// a failed start sets `error`, so this loop still terminates
				start(registration)
				progress = true
				changed = true
			}
			if (!progress) {
				const fallback = registrations.find(startable)
				if (fallback) {
					start(fallback)
					progress = true
					changed = true
				}
			}
		}
		return changed
	}

	const assertNoCycles = () => {
		const visiting = new Set<Registration>()
		const done = new Set<Registration>()
		const visit = (registration: Registration, path: string[]) => {
			if (done.has(registration)) return
			const here = [...path, registration.definition.friendlyName]
			if (visiting.has(registration)) throw new Error(`[${friendlyName}] dependency cycle: ${here.join(" -> ")}`)
			visiting.add(registration)
			for (const identity of [...(registration.definition.consumes ?? []), ...(registration.definition.optional ?? [])]) {
				const provider = providers.get(identity)
				if (provider) visit(provider, here)
			}
			visiting.delete(registration)
			done.add(registration)
		}
		for (const registration of registrations) visit(registration, [])
	}

	const unregister = (registration: Registration) => {
		const index = registrations.indexOf(registration)
		if (index >= 0) registrations.splice(index, 1)
		for (const identity of registration.definition.produces ?? []) {
			if (providers.get(identity) === registration) providers.delete(identity)
		}
	}

	const internals: Internals = {
		findProvider,
		deactivate,
		notify,
		children: new Set(),
		activatePass() {
			let changed = activateLocal()
			for (const child of internals.children) if (child.activatePass()) changed = true
			return changed
		},
		root: () => parentInternals ? parentInternals.root() : internals,
		// activation runs from the root, so a change in a parent can start services in child containers
		activateTree() {
			if (activating) return
			activating = true
			try {
				while (internals.activatePass()) { /* until stable */ }
			} finally {
				activating = false
			}
		},
		disposeAll() {
			if (disposed) return
			for (const child of [...internals.children]) child.disposeAll()
			for (const registration of [...registrations].reverse()) deactivate(registration)
			registrations.length = 0
			providers.clear()
			disposed = true
			parentInternals?.children.delete(internals)
			listeners.clear()
		},
	}
	parentInternals?.children.add(internals)

	const container: ServiceContainer = {
		friendlyName,
		parent,
		get isDisposed() { return disposed },
		addServices(...definitions) {
			assertAlive()
			const added: Registration[] = []
			for (const definition of definitions) {
				for (const identity of definition.produces ?? []) {
					const existing = providers.get(identity)
					if (existing) {
						for (const registration of added) unregister(registration)
						throw new Error(`[${friendlyName}] "${definition.friendlyName}" produces ${identity.description}, which "${existing.definition.friendlyName}" already produces`)
					}
				}
				const registration: Registration = { definition, active: false, resolvedOptional: new Set(), dependents: new Set() }
				for (const identity of definition.produces ?? []) providers.set(identity, registration)
				registrations.push(registration)
				added.push(registration)
			}
			try {
				assertNoCycles()
			} catch (err) {
				for (const registration of added) unregister(registration)
				throw err
			}
			internals.root().activateTree()
			let removed = false
			return {
				dispose() {
					if (removed || disposed) return
					removed = true
					for (const registration of [...added].reverse()) {
						deactivate(registration)
						unregister(registration)
					}
					// dependents that can do without (optional) or have another provider restart
					internals.root().activateTree()
				}
			}
		},
		get<T>(identity: Identity<T>) {
			const registration = findProvider(identity)
			return registration?.active ? registration.instance as T : undefined
		},
		whenAvailable<T>(identity: Identity<T>) {
			const current = container.get(identity)
			if (current !== undefined) return Promise.resolve(current)
			return new Promise<T>((resolve) => {
				const off = container.subscribe(() => {
					const instance = container.get(identity)
					if (instance === undefined) return
					off()
					resolve(instance)
				})
			})
		},
		get pendingServices() {
			return registrations.filter((r) => !r.active && !r.error).map((r) => r.definition.friendlyName)
		},
		get failedServices() {
			return registrations.filter((r) => r.error).map((r) => ({ friendlyName: r.definition.friendlyName, error: r.error }))
		},
		subscribe(listener) {
			listeners.add(listener)
			return () => { listeners.delete(listener) }
		},
		dispose: () => internals.disposeAll(),
	}
	internalsOf.set(container, internals)
	return container
}
