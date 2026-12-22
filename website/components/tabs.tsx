"use client"

import { Tab, TabList } from "@fluentui/react-components"
import { type ReactNode, useId, useState } from "react"

type Panel = { id: string; name: string; panel: ReactNode }

/** One choice of several, e.g. the language of a project: a row of tabs, and only the chosen panel shows. */
export function Tabs({ label, panels }: { label: string; panels: Panel[] }) {
	const [open, setOpen] = useState(panels[0]?.id)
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
