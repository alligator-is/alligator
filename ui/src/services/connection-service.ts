import { defineService } from "../core/service-container.ts"
import {
	ConnectionServiceIdentity,
	type AppError, type BalancedResult, type CandidateList, type ConnectionInfo, type IConnectionService, type Invoke, type KeptConnection, type MakeChannel, type MethodInfo, type StreamEvent,
} from "../core/identities.ts"
import { plainTexts } from "./method-text.ts"

/** Whether `e` is an error of a Tauri command (`{ code, params }`). */
export function isAppError(e: unknown): e is AppError {
	return typeof e === "object" && e !== null && typeof (e as AppError).code === "string"
}

/**
 * One argument in the form the Rust part reads like `alligator node call`: a string `hex:…` stays (bytes),
 * everything else becomes JSON (so the text "42" stays text and is not read as a number).
 */
export function argText(value: unknown): string {
	if (typeof value === "string" && value.startsWith("hex:")) return value
	return JSON.stringify(value ?? null)
}

/**
 * The only way from the UI to the Rust part of the app: Tauri commands. The UI never talks to the
 * network itself and never sees keys (PLANUNG 9.3b). Results arrive as JSON text from the Rust part, so
 * object keys keep the node's order. Without Tauri (`invoke` undefined, browser preview) every call
 * fails with `noTauri`.
 */
export function createConnectionService(invoke: Invoke | undefined, channel?: MakeChannel): IConnectionService {
	const run = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
		if (!invoke) throw { code: "noTauri" } satisfies AppError
		return await invoke<T>(command, args)
	}
	return {
		available: invoke !== undefined,
		appInfo: () => run("app_info"),
		async connect(target) {
			return JSON.parse(await run<string>("connect", { target })) as ConnectionInfo
		},
		async disconnect(id) {
			await run("disconnect", { id })
		},
		async keep(target, peer) {
			await run("kept_add", { target, peer })
		},
		kept: () => run<KeptConnection[]>("kept_list"),
		async forget(peer, kind) {
			await run("kept_remove", { peer, kind })
		},
		async call(id, method, args) {
			return JSON.parse(await run<string>("call", { id, method, args: args.map(argText) }))
		},
		async describe(id, lang) {
			return plainTexts(JSON.parse(await run<string>("describe", { id, lang: lang ?? "" })) as MethodInfo[])
		},
		async candidates(method, kind, needs) {
			return JSON.parse(await run<string>("candidates", { method, kind, needs: needs ?? null })) as CandidateList
		},
		async balancedCall(method, args, options) {
			const o = { needs: options?.needs ?? null, mode: options?.mode ?? null, key: options?.key ?? null }
			return JSON.parse(await run<string>("balanced_call", { method, args: args.map(argText), ...o })) as BalancedResult
		},
		async openStream(id, method, args, onEvent, options) {
			if (!channel) throw { code: "noTauri" } satisfies AppError
			const onMessage = (text: string) => onEvent(JSON.parse(text) as StreamEvent)
			const opts = options ? { ...options, inItems: options.inItems?.map(argText) } : undefined
			return await run<number>("open_stream", { id, method, args: args.map(argText), options: opts, onEvent: channel(onMessage) })
		},
		saveBytes: (path, hex) => run<number>("save_bytes", { path, hex }),
		loadBytes: (path) => run<string>("load_bytes", { path }),
		fileHead: async (path) => JSON.parse(await run<string>("file_head", { path })) as { size: number, head: string },
		async closeStream(stream) {
			await run("close_stream", { stream })
		},
		copySecret: (text) => run<boolean>("copy_secret", { text }),
		async admin(id, op, args) {
			return JSON.parse(await run<string>("admin", { id, op, args }))
		},
	}
}

export const connectionServiceDefinition = (invoke: Invoke | undefined, channel?: MakeChannel) => defineService({
	friendlyName: "Connection",
	produces: [ConnectionServiceIdentity],
	factory: () => createConnectionService(invoke, channel),
})
