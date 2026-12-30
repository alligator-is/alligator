/** Answers of the connected nodes to methods without arguments, for the area "Access": again every 10 s and after a change. */
import { useEffect, useState } from "react"
import { NetworkServiceIdentity, type NodeEntry } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { oncePerNode, type Answer } from "../services/device-list.ts"
import { invites } from "../services/invite-watch.ts"
import { useService, useStore } from "../shell/use-store.ts"

/** The connected nodes, each once, also with two connections. */
export const useNodes = (): NodeEntry[] => oncePerNode(useStore(useService(NetworkServiceIdentity).nodes))

/** Counts the changes: what shows the key, the devices, the invitations or the partners loads them again. */
const changes = createStore(0)
export const changed = () => changes.set(changes.get() + 1)
/** Another number after each change. */
export const useChanges = (): number => useStore(changes)

/**
 * What these nodes answer, by connection; a node that does not know the method is left out, one that has not answered
 * yet as well. `read`: how to ask, if not with a plain call (root IDs as text only come from the Rust part).
 */
export function useAnswers<T>(nodes: NodeEntry[], method: string, read?: (node: number) => Promise<T>): Map<number, Answer<T>> {
	const network = useService(NetworkServiceIdentity)
	const n = useChanges()
	const [answers, setAnswers] = useState<Map<number, Answer<T>>>(new Map())
	const ids = nodes.filter((x) => invites(x, method)).map((x) => x.id)
	const key = ids.join()
	useEffect(() => {
		if (!key) return
		let live = true
		const load = () => {
			for (const id of key.split(",").map(Number)) {
				void (read ? read(id) : network.call(id, method, []) as Promise<T>).then((value): Answer<T> => ({ value }), (error: unknown): Answer<T> => ({ error }))
					.then((a) => { if (live) setAnswers((m) => new Map(m).set(id, a)) })
			}
		}
		load()
		const timer = setInterval(load, 10_000)
		return () => { live = false; clearInterval(timer) }
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [network, key, method, n])
	return new Map(ids.flatMap((id) => { const a = answers.get(id); return a ? [[id, a] as const] : [] }))
}

/** The value of one node, `undefined` while there is none. */
export function valueOf<T>(answers: Map<number, Answer<T>>, node: number): T | undefined {
	const a = answers.get(node)
	return a && "value" in a ? a.value : undefined
}
