import { Body1, Caption1, makeStyles, Subtitle1, tokens } from "@fluentui/react-components"
import { defineService } from "../core/service-container.ts"
import { NetworkServiceIdentity, SelectionServiceIdentity, ShellServiceIdentity } from "../core/identities.ts"
import { useService, useStore } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { IdText, useIdMask } from "./node-view.tsx"
import { isId } from "../services/privacy.ts"

const useStyles = makeStyles({
	root: { padding: "20px 24px", overflow: "auto", height: "100%", boxSizing: "border-box" },
	table: { borderCollapse: "collapse", marginTop: "12px" },
	key: { color: tokens.colorNeutralForeground3, paddingRight: "16px", verticalAlign: "top", whiteSpace: "nowrap" },
	value: { fontFamily: tokens.fontFamilyMonospace, wordBreak: "break-all", paddingBottom: "4px" },
	hint: { color: tokens.colorNeutralForeground3, wordBreak: "break-all" },
})

/** A status value as one line: text as is, everything else as JSON. */
export function valueText(v: unknown): string {
	return typeof v === "string" ? v : JSON.stringify(v)
}

/** The values of `admin.status`, keys sorted (like `alligator node status`); IDs with eye and copy. */
export function StatusTable({ status }: { status: Record<string, unknown> }) {
	const styles = useStyles()
	const mask = useIdMask()
	const rows = Object.entries(status).sort(([a], [b]) => a.localeCompare(b))
	return (
		<table className={styles.table}>
			<tbody>
				{rows.map(([k, v]) => (
					<tr key={k}><td className={styles.key}>{k}</td><td className={styles.value}>{typeof v === "string" && isId(v) ? <IdText id={v} keep={16} /> : mask(valueText(v))}</td></tr>
				))}
			</tbody>
		</table>
	)
}

/** Central view of Access: `admin.status` of the selected node. */
export function StatusView() {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const selection = useService(SelectionServiceIdentity)
	const nodes = useStore(network.nodes)
	const id = useStore(selection.node)
	const node = nodes.find((n) => n.id === id)
	const mask = useIdMask()
	if (!node) return <div className={styles.root}><Body1 className={styles.hint}>{t("status.none")}</Body1></div>
	return (
		<div className={styles.root}>
			<Subtitle1>{t("status.title")}</Subtitle1>
			<Caption1 className={styles.hint} block><IdText id={node.peer} keep={12} size={200} peer /> · {mask(node.to)}</Caption1>
			<StatusTable status={node.status as Record<string, unknown>} />
		</div>
	)
}

/** Extension "Status": the central content. */
export const statusExtension = defineService({
	friendlyName: "status",
	consumes: [ShellServiceIdentity],
	factory: (shell) => shell.addCentralContent({ key: "status", component: StatusView, workspaces: ["access"] }),
})
