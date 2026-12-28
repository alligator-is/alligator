import { useEffect, useId } from "react"
import {
	FluentProvider, Toast, ToastBody, Toaster, ToastTitle, useToastController,
} from "@fluentui/react-components"
import type { ServiceContainer } from "./core/service-container.ts"
import { AppearanceServiceIdentity, NotificationServiceIdentity, ShellServiceIdentity } from "./core/identities.ts"
import { MessageText } from "./extensions/node-view.tsx"
import Shell from "./shell/Shell.tsx"
import { ServiceContainerContext, useOptionalService, useStore } from "./shell/use-store.ts"
import { darkTheme, lightTheme } from "./theme.ts"

/** Shows the notifications of the services as toasts. */
function Notifications() {
	const toasterId = useId()
	const { dispatchToast } = useToastController(toasterId)
	const notifications = useOptionalService(NotificationServiceIdentity)
	useEffect(() => notifications?.notifications.on((n) => dispatchToast(
		<Toast><ToastTitle><MessageText text={n.title} /></ToastTitle>{n.body ? <ToastBody><MessageText text={n.body} /></ToastBody> : null}</Toast>,
		// short for success, so that piled-up messages do not cover buttons for long
		{ intent: n.intent, timeout: n.intent === "error" ? 8000 : n.intent === "warning" ? 5000 : 2500 },
	)), [notifications, dispatchToast])
	// bottom centre above the status bar: not over the buttons at the bottom of the docks; the history keeps everything
	return <Toaster toasterId={toasterId} position="bottom" offset={{ vertical: 34 }} limit={3} />
}

function Body() {
	const shell = useOptionalService(ShellServiceIdentity)
	return <>
		{shell ? <Shell shell={shell} /> : null}
		<Notifications />
	</>
}

/** The app: green theme (light unless the user chose light), the container, the shell and the toasts. */
export function App({ container }: { container: ServiceContainer }) {
	const dark = useStore(container.get(AppearanceServiceIdentity)!.dark)
	useEffect(() => {
		document.documentElement.style.colorScheme = dark ? "dark" : "light"
		document.documentElement.style.background = dark ? darkTheme.colorNeutralBackground1 : lightTheme.colorNeutralBackground1
		if ("__TAURI_INTERNALS__" in globalThis) {
			// The window's title bar follows the theme; without Tauri (browser preview) there is none.
			import("@tauri-apps/api/window").then((w) => w.getCurrentWindow().setTheme(dark ? "dark" : "light")).catch(() => {})
		}
	}, [dark])
	return (
		<FluentProvider theme={dark ? darkTheme : lightTheme} style={{ height: "100%" }}>
			<ServiceContainerContext.Provider value={container}>
				<Body />
			</ServiceContainerContext.Provider>
		</FluentProvider>
	)
}
