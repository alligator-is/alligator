/**
 * Builds the service container of the app (PLANUNG 9.3b):
 * the core services (framework-free, also headless), the built-in extensions (each one can be left out)
 * and own extensions via `services`.
 */
import { createServiceContainer, type AnyServiceDefinition, type ServiceContainer } from "./core/service-container.ts"
import type { Invoke, Lang, MakeChannel } from "./core/identities.ts"
import { settingsServiceDefinition } from "./services/settings-service.ts"
import { notificationServiceDefinition } from "./services/notification-service.ts"
import { commandServiceDefinition } from "./services/command-service.ts"
import { appearanceServiceDefinition } from "./services/appearance-service.ts"
import { i18nServiceDefinition } from "./services/i18n-service.ts"
import { connectionServiceDefinition } from "./services/connection-service.ts"
import { networkServiceDefinition } from "./services/network-service.ts"
import { selectionServiceDefinition } from "./services/selection-service.ts"
import { signingServiceDefinition } from "./services/signing-service.ts"
import { inviteServiceDefinition } from "./services/invite-service.ts"
import { runServiceDefinition } from "./services/run-service.ts"
import { licenseServiceDefinition } from "./services/licenses.ts"
import { shellServiceDefinition } from "./shell/shell-service.ts"
import { networkCommandsDefinition } from "./services/network-commands.ts"
import { nicknameServiceDefinition } from "./services/nickname-service.ts"
import { metricsServiceDefinition } from "./services/metrics-service.ts"

/** Options of the app. */
export type AppOptions = {
	/** Tauri's `invoke`; undefined in the browser preview and in tests without the Rust part. */
	invoke: Invoke | undefined
	/** Tauri's `Channel` for streams; undefined without the Rust part. */
	channel?: MakeChannel
	/** Language when the user hasn't chosen one (system language). */
	lang: Lang
	/** Persist settings (layout, language) in localStorage. Default true. */
	persist?: boolean
	/** The built-in extensions (views); see `extensions/built-ins.ts`. */
	extensions?: AnyServiceDefinition[]
	/** Keys of built-in extensions to leave out. */
	exclude?: string[]
	/** Own extensions; they may consume any service. */
	services?: AnyServiceDefinition[]
}

/** The framework-free core every variant (with UI or headless) runs on. */
export function coreServiceDefinitions(options: AppOptions): AnyServiceDefinition[] {
	return [
		settingsServiceDefinition({ persist: options.persist ?? true }),
		nicknameServiceDefinition,
		notificationServiceDefinition,
		commandServiceDefinition,
		i18nServiceDefinition(options.lang),
		appearanceServiceDefinition,
		connectionServiceDefinition(options.invoke, options.channel),
		signingServiceDefinition(options.invoke),
		inviteServiceDefinition(options.invoke, options.channel),
		runServiceDefinition(options.invoke),
		licenseServiceDefinition(options.invoke),
		networkServiceDefinition,
		// without the Rust part (tests, browser preview) there is nothing to check
		metricsServiceDefinition(options.invoke ? undefined : 0),
		selectionServiceDefinition,
		networkCommandsDefinition,
		shellServiceDefinition(),
	]
}

/** The container with core services, built-in extensions (minus `exclude`) and own services. */
export function createAppContainer(options: AppOptions): ServiceContainer {
	const container = createServiceContainer("alligator")
	const exclude = new Set(options.exclude ?? [])
	const builtIns = (options.extensions ?? []).filter((e) => !exclude.has(e.friendlyName))
	container.addServices(...coreServiceDefinitions(options), ...builtIns, ...(options.services ?? []))
	return container
}
