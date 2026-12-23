/**
 * Privacy of the selected node (PLANUNG 61, step 5.2), shown as a fold-out section in the node view: export or
 * deletion of what the node keeps about a peer (`admin.privacy.*`, SPEC 14.4).
 */
import { useState } from "react"
import { Button, Caption1, Field } from "@fluentui/react-components"
import { DeleteRegular, SaveRegular } from "@fluentui/react-icons"
import { ConnectionServiceIdentity, I18nServiceIdentity, NotificationServiceIdentity } from "../core/identities.ts"
import { bytesToHex, sizeText } from "../services/bytes.ts"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { ConfirmButton, IdInput, NoNode, useIdMask, useSelectedNode, useViewStyles } from "./node-view.tsx"
import { PathInput } from "./path-input.tsx"

/** Panel "Privacy": what the node keeps about a peer – export, or delete (SPEC 14.4). */
export function PrivacyPanel() {
	const mask = useIdMask()
	const styles = useViewStyles()
	const t = useText()
	const { id, network } = useSelectedNode()
	const notifications = useOptionalService(NotificationServiceIdentity)
	const [peer, setPeer] = useState("")
	const [result, setResult] = useState<string | undefined>()
	const [busy, setBusy] = useState(false)
	/** The export to save as a file, and where. */
	const [exported, setExported] = useState(false)
	const [path, setPath] = useState("")
	const connection = useService(ConnectionServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	if (id === undefined) return <NoNode />
	const save = async () => {
		try {
			// complete, also when IDs are hidden on the screen
			const size = await connection.saveBytes(path.trim(), bytesToHex(new TextEncoder().encode(result + "\n")))
			notifications?.notify({ intent: "success", title: t("bytes.saved", { size: sizeText(size), path: path.trim() }) })
		} catch (e) {
			notifications?.notify({ intent: "error", title: t("bytes.saveFailed"), body: errorText(e, i18n) })
		}
	}
	const run = async (op: "privacy.export" | "privacy.delete") => {
		setBusy(true)
		try {
			const r = await network.admin(id, op, [peer])
			setResult(JSON.stringify(r, null, 2))
			setExported(op === "privacy.export")
			if (op === "privacy.delete") notifications?.notify({ intent: "success", title: t("privacy.deleted") })
		} catch {
			setResult(undefined)
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className={styles.root}>
			<Caption1 className={styles.hint}>{t("privacy.hint")}</Caption1>
			<Field label={t("privacy.peer")}><IdInput value={peer} onChange={(_, d) => { setPeer(d.value); setResult(undefined) }} /></Field>
			<div className={styles.row}>
				<Button disabled={!peer.trim() || busy} onClick={() => void run("privacy.export")}>{t("privacy.export")}</Button>
				<ConfirmButton icon={<DeleteRegular />} disabled={!peer.trim() || busy} onConfirm={() => void run("privacy.delete")}>{t("privacy.delete")}</ConfirmButton>
			</div>
			{result !== undefined ? <pre className={styles.pre}>{mask(result)}</pre> : null}
			{result !== undefined && exported ? (
				<div className={styles.row} data-privacy-save="">
					<Field className={styles.grow} label={t("bytes.saveAs")}>
						<PathInput kind="save" size="small" value={path} placeholder="C:\…\auskunft.json" onChange={(_, d) => setPath(d.value)} onPick={setPath} />
					</Field>
					<Button size="small" icon={<SaveRegular />} disabled={!path.trim()} onClick={() => void save()}>{t("bytes.save")}</Button>
				</div>
			) : null}
		</div>
	)
}
