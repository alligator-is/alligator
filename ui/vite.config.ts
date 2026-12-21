import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

// Build of the UI only (PLANUNG 9.3b): Tauri loads dist/ in the app and the dev server while developing.
// Only on loopback, fixed port for tauri.conf.json (devUrl).
export default defineConfig({
	plugins: [react()],
	clearScreen: false,
	server: { host: "127.0.0.1", port: 5183, strictPort: true },
	build: { target: "es2022", outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 2000 },
})
