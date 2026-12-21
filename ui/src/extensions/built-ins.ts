/**
 * The built-in extensions (PLANUNG 9.3b): each view is one, and each can be left out by its
 * `friendlyName` (`exclude` of `createAppContainer`).
 */
import type { AnyServiceDefinition } from "../core/service-container.ts"
import { nodesExtension } from "./nodes-panel.tsx"
import { methodsExtension } from "./methods-panel.tsx"
import { settingsDialogExtension } from "./settings-dialog.tsx"
import { peersExtension } from "./peers-panel.tsx"
import { logExtension } from "./log-panel.tsx"
import { accessExtension } from "./access-panels.tsx"
import { settingsExtension } from "./settings-panels.tsx"
import { signingExtension } from "./signing-panels.tsx"
import { runExtension } from "./run-panels.tsx"
import { statusBarExtension } from "./status-bar.tsx"
import { paletteExtension } from "./palette.tsx"
import { firstNetworkExtension } from "./first-network.tsx"
import { overviewExtension } from "./overview.tsx"
import { centerViewsExtension } from "./center-views.tsx"
import { issuedExtension } from "./issued-panel.tsx"
import { accessViewExtension } from "./access-view.tsx"

export const BUILT_INS: AnyServiceDefinition[] = [
	nodesExtension, methodsExtension, peersExtension, logExtension, accessExtension, settingsExtension, signingExtension, runExtension,
	settingsDialogExtension, statusBarExtension, paletteExtension, firstNetworkExtension, issuedExtension,
	// last: the app starts in the overview, after the other workspaces are there
	centerViewsExtension, accessViewExtension,
	overviewExtension,
]
