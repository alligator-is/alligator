import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { invoke as tauriInvoke } from "@tauri-apps/api/core"
import type { Invoke } from "./core/identities.ts"
import { createAppContainer } from "./create-app.ts"
import { BUILT_INS } from "./extensions/built-ins.ts"
import { langOf } from "./services/i18n-service.ts"
import { App } from "./App.tsx"

/** Inside Tauri the Rust part answers; in a plain browser (preview) there is none. */
const inTauri = "__TAURI_INTERNALS__" in globalThis
const invoke: Invoke | undefined = inTauri ? (command, args) => tauriInvoke(command, args) : undefined

const container = createAppContainer({ invoke, lang: langOf(navigator.language), extensions: BUILT_INS })

createRoot(document.getElementById("root")!).render(<StrictMode><App container={container} /></StrictMode>)
