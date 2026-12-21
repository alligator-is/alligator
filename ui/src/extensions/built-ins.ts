/**
 * The built-in extensions (PLANUNG 9.3b): each view is one, and each can be left out by its
 * `friendlyName` (`exclude` of `createAppContainer`).
 */
import type { AnyServiceDefinition } from "../core/service-container.ts"
import { nodesExtension } from "./nodes-panel.tsx"
import { statusExtension } from "./status-view.tsx"
import { methodsExtension } from "./methods-panel.tsx"
import { languageExtension } from "./language-switch.tsx"
import { appearanceExtension } from "./appearance-switch.tsx"
import { peersExtension } from "./peers-panel.tsx"
import { logExtension } from "./log-panel.tsx"
import { accessExtension } from "./access-panels.tsx"
import { settingsExtension } from "./settings-panels.tsx"
import { signingExtension } from "./signing-panels.tsx"
import { runExtension } from "./run-panels.tsx"

export const BUILT_INS: AnyServiceDefinition[] = [
	nodesExtension, statusExtension, methodsExtension, peersExtension, logExtension, accessExtension, settingsExtension, signingExtension, runExtension,
	appearanceExtension, languageExtension,
]
