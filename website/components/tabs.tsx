"use client"

import { Tab, TabList } from "@fluentui/react-components"
import { type ReactNode, useId, useState, useSyncExternalStore } from "react"

type Panel = { id: string; name: string; panel: ReactNode }

/** The choice of each group of tabs, as long as the page is open; nothing is stored. */
const chosen = new Map<string, string>()
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => {
	listeners.add(f)
	return () => void listeners.delete(f)
}

/**
 * One choice of several, e.g. the language of a project: a row of tabs, and only the chosen panel shows.
 * Tabs of the same `group` change together, so the reader chooses a language once.
 */
export function Tabs({ label, panels, group }: { label: string; panels: Panel[]; group?: string }) {
	const [own, setOwn] = useState(panels[0]?.id)
	const shared = useSyncExternalStore(subscribe, () => (group ? chosen.get(group) : undefined), () => undefined)
	const open = panels.some((p) => p.id === shared) ? shared : own
	const setOpen = (id: string) => {
		setOwn(id)
		if (!group) return
		chosen.set(group, id)
		for (const f of listeners) f()
	}
	const id = useId()
	return (
		<div className="tabs">
			<TabList selectedValue={open} onTabSelect={(_, d) => setOpen(String(d.value))} aria-label={label}>
				{panels.map((p) => (
					<Tab key={p.id} value={p.id} id={`${id}tab-${p.id}`} aria-controls={`${id}panel-${p.id}`}>
						{p.name}
					</Tab>
				))}
			</TabList>
			{panels.map((p) => (
				<div key={p.id} id={`${id}panel-${p.id}`} role="tabpanel" aria-labelledby={`${id}tab-${p.id}`} hidden={p.id !== open}>
					{p.panel}
				</div>
			))}
		</div>
	)
}
