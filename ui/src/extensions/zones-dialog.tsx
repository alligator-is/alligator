/**
 * Dialog "Zones" (PLANUNG ZBB3): a master key signs for the selected node that it belongs to zones or other
 * groups, and the node keeps the token among its own. Whoever spreads calls over nodes can then ask for a
 * zone (SPEC 12.5). The token only passes through; no right is in it.
 */
import { useState } from "react"
import { Button, Caption1, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, ToggleButton } from "@fluentui/react-components"
import { SignatureRegular } from "@fluentui/react-icons"
import { NetworkServiceIdentity, NotificationServiceIdentity, SigningServiceIdentity, type NodeEntry } from "../core/identities.ts"
import { DURATIONS } from "../services/invite.ts"
import { zoneGroups } from "../services/zones.ts"
import { useOptionalService, useService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { GroupBadges } from "./candidates.tsx"
import { useViewStyles } from "./node-view.tsx"
import { useSigner } from "./signer.tsx"

export function ZonesDialog({ node, onClose, onDone }: { node: NodeEntry, onClose: () => void, onDone: () => unknown }) {
	const styles = useViewStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const signing = useService(SigningServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const signer = useSigner()
	const [text, setText] = useState("")
	const [days, setDays] = useState<number>(90)
	const [busy, setBusy] = useState(false)
	const groups = zoneGroups(text)
	const now = (node.status as { groups?: unknown } | undefined)?.groups
	const sign = () => signer.withRoot((root) => void (async () => {
		if (!groups) return
		setBusy(true)
		try {
			const token = await signing.issue({ root: root.path, holder: node.peer, rights: [], prefixes: [], groups, expiresMs: Date.now() + days * 86_400_000 })
			const trusted = await network.admin(node.id, "roots.ls", []) as string[]
			// of a master key the node does not trust itself: then it has to be told which one it is
			await network.admin(node.id, "tokens.put", trusted.includes(root.rootId) ? [token.token] : [token.token, root.rootId])
			notifications?.notify({ intent: "success", title: t("zones.done", { groups: groups.join(", ") }) })
			onClose()
			await onDone()
		} catch {
			// reported by the services
		} finally {
			setBusy(false)
		}
	})())
	return (
		<Dialog open onOpenChange={(_, d) => { if (!d.open) onClose() }}>
			<DialogSurface style={{ maxWidth: 480 }} aria-label={t("zones.title")} data-zones-dialog="">
				<DialogBody>
					<DialogTitle>{t("zones.title")}</DialogTitle>
					<DialogContent style={{ display: "flex", flexDirection: "column", gap: 12 }}>
						<Caption1 className={styles.hint}>{t("zones.hint")}</Caption1>
						{Array.isArray(now) && now.length > 0 ? (
							<div className={styles.row}><Caption1>{t("zones.now")}</Caption1><GroupBadges groups={now as string[]} /></div>
						) : null}
						<Field label={t("zones.field")} hint={t("zones.fieldHint")} validationMessage={groups ? undefined : t("zones.invalid")}>
							<Input autoFocus value={text} placeholder="ch, eu" onChange={(_, d) => setText(d.value)} data-zones-input="" />
						</Field>
						{groups?.length ? (
							<div className={styles.row}><Caption1>{t("zones.becomes")}</Caption1><GroupBadges groups={groups} /></div>
						) : null}
						<Field label={t("zones.days")}>
							<div className={styles.row}>
								{DURATIONS.map((d) => <ToggleButton key={d} size="small" appearance={days === d ? "primary" : "secondary"} checked={days === d} onClick={() => setDays(d)}>{t(`access.days.${d}`)}</ToggleButton>)}
							</div>
						</Field>
						<Caption1 className={styles.hint}>{t("zones.rights")}</Caption1>
					</DialogContent>
					<DialogActions>
						<Button onClick={onClose}>{t("signing.cancel")}</Button>
						<Button appearance="primary" icon={<SignatureRegular />} disabled={!groups?.length || busy} onClick={sign} data-zones-sign="">{t("signing.sign")}</Button>
					</DialogActions>
				</DialogBody>
			</DialogSurface>
			{signer.dialog}
		</Dialog>
	)
}
