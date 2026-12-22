import { makeStyles, tokens } from "@fluentui/react-components"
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
