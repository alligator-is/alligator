import { defineService, type IDisposable } from "../core/service-container.ts"
import { createStore } from "../core/store.ts"
import { InviteServiceIdentity, type AppError, type IInviteService, type Invoke, type MakeChannel } from "../core/identities.ts"
import type { HeldInfo, InviteInspect } from "./invitations.ts"

/**
 * Invitations in the Rust part (PLANUNG 68.6): reading one (the code stays there) and the links
 * `alligator://invite/…` the system opens the app with, also while it runs (deep link). Errors are
 * rethrown; the views show them where the text was typed.
 */
export function createInviteService(invoke: Invoke | undefined, channel?: MakeChannel): IInviteService & IDisposable {
	const run = async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
		if (!invoke) throw { code: "noTauri" } satisfies AppError
		return JSON.parse(await invoke<string>(command, args)) as T
	}
	const link = createStore<string | undefined>(undefined)
	// once: links from the start and every later one
	if (invoke && channel) void Promise.resolve(invoke("link_watch", { onLink: channel((l) => link.set(l)) })).catch(() => {})
	return {
		inspect: (text, own) => run<InviteInspect>("invite_inspect", { text, own: own ?? null }),
		heldInfo: (node, ref) => run<HeldInfo>("held_info", { node, tokenRef: ref }),
		link,
		front() {
			if (invoke) void Promise.resolve(invoke("window_front")).catch(() => {})
		},
		dispose() { },
	}
}

export const inviteServiceDefinition = (invoke: Invoke | undefined, channel?: MakeChannel) => defineService({
	friendlyName: "Invite",
	produces: [InviteServiceIdentity],
	factory: () => createInviteService(invoke, channel),
})
