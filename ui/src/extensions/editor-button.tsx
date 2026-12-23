/** "Open in VS Code" and "Open in Claude" (PLANUNG PN22): what is installed, for nodes with code of their own. */
import { useEffect, useState } from "react"
import { Button } from "@fluentui/react-components"
import { BotSparkleRegular, CodeRegular } from "@fluentui/react-icons"
import { RunServiceIdentity, type CodeInfo, type RunNode } from "../core/identities.ts"
import { createStore } from "../core/store.ts"
import { samePath } from "../services/node-rows.ts"
import { useOptionalService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"

const NO_RUN = createStore<RunNode[]>([])
const ICONS = { vscode: <CodeRegular />, claude: <BotSparkleRegular /> }

/** `path`: the `node.json` on this computer; nothing without one. */
export function EditorButtons({ path }: { path: string | undefined }) {
	const t = useText()
	const run = useOptionalService(RunServiceIdentity)
	const program = useStore(run?.nodes ?? NO_RUN).find((r) => path && samePath(r.path, path))?.program ?? undefined
	const [info, setInfo] = useState<CodeInfo>()
	useEffect(() => {
		let gone = false
		setInfo(undefined)
		if (run && path) void run.codeInfo(path, program).then((i) => { if (!gone) setInfo(i) })
		return () => { gone = true }
	}, [run, path, program])
	if (!run || !path || !info?.folder) return null
	return <>{info.apps.map((app) => (
		<Button key={app} size="small" icon={ICONS[app]} title={info.folder ?? ""} data-open-code={app}
			onClick={() => void run.openCode(path, app, program).catch(() => {})}>{t(`center.openCode.${app}`)}</Button>
	))}</>
}
