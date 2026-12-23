/** "Open in VS Code" (PLANUNG PN22): only with VS Code installed and for nodes with code of their own. */
import { useEffect, useState } from "react"
import { Button } from "@fluentui/react-components"
import { CodeRegular } from "@fluentui/react-icons"
import { RunServiceIdentity, type NodeEntry, type RunNode } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { samePath } from "../services/node-rows.ts"
import { useOptionalService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"

const NO_RUN = createStore<RunNode[]>([])

export function EditorButton({ node }: { node: NodeEntry }) {
	const t = useText()
	const run = useOptionalService(RunServiceIdentity)
	const program = useStore(run?.nodes ?? NO_RUN).find((r) => samePath(r.path, node.to))?.program ?? undefined
	const [folder, setFolder] = useState<string>()
	const path = node.kind === "local" ? node.to : undefined
	useEffect(() => {
		let gone = false
		setFolder(undefined)
		if (run && path) void run.codeFolder(path, program).then((f) => { if (!gone) setFolder(f) })
		return () => { gone = true }
	}, [run, path, program])
	if (!run || !path || !folder) return null
	return (
		<Button size="small" icon={<CodeRegular />} title={folder} data-open-code=""
			onClick={() => void run.openCode(path, program).catch(() => {})}>{t("center.openCode")}</Button>
	)
}
