/**
 * Dialog "Gruppen ändern" at a redemption (SPEC 2, `admin.invites.regroup`; PLANUNG GR1): what a single invited
 * device may do from now on. The node does all of it; a group taken away ends at once.
 */
import { useEffect, useState } from "react"
import {
	Body1, Button, Caption1, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, makeStyles, Spinner, tokens,
} from "@fluentui/react-components"
import { PeopleTeamRegular } from "@fluentui/react-icons"
import { I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, type NodeEntry } from "../core/identities.ts"
import { groupHelp, groups as readGroups, type Group } from "../services/admin-forms.ts"
import { groupsProblem, groupsTaken, peerArg, peerText, redemptionGroups, type InviteConfig, type InviteInfo, type Redemption } from "../services/invitations.ts"
import { readInviteConfig } from "../services/invite-watch.ts"
import { errorText } from "../services/network-service.ts"
import { useText } from "../shell/Shell.tsx"
import { useOptionalService, useService } from "../shell/use-store.ts"
import { IdText, MessageText } from "./node-view.tsx"

const useStyles = makeStyles({
	form: { display: "flex", flexDirection: "column", gap: "14px" },
	checks: { display: "flex", flexDirection: "column", gap: "2px" },
	hint: { color: tokens.colorNeutralForeground3 },
	error: { color: tokens.colorPaletteRedForeground1, wordBreak: "break-word" },
	action: { whiteSpace: "nowrap", flexShrink: 0 },
})

/** `onDone`: the groups were changed, the list is to be read again. */
export function GroupsDialog({ node, info, r, onDone, onClose }: { node: NodeEntry, info: InviteInfo, r: Redemption, onDone: () => void, onClose: () => void }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	const before = redemptionGroups(info, r)
	const [config, setConfig] = useState<InviteConfig>()
	const [groups, setGroups] = useState<Group[]>([])
	const [chosen, setChosen] = useState(before)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string>()
	useEffect(() => {
		let live = true
		void readInviteConfig(network, node.id).then((c) => {
			if (!live) return
			setConfig(c)
			// one that the node no longer gives cannot be kept
			setChosen((l) => l.filter((g) => c?.groups.includes(g)))
		}, (e: unknown) => { if (live) setError(errorText(e, i18n)) })
		void network.call(node.id, "admin.groups.ls", []).then((g) => { if (live) setGroups(readGroups(g)) }, () => undefined)
		return () => { live = false }
	}, [network, node.id, i18n])
	const problem = config === undefined ? undefined : groupsProblem(chosen, config)
	const same = chosen.length === before.length && chosen.every((g) => before.includes(g))
	const save = async () => {
		setBusy(true)
		setError(undefined)
		try {
			await network.call(node.id, "admin.invites.regroup", [info.id, peerArg(r.peer), chosen])
			notifications?.notify({ intent: "success", title: t("inv.regrouped") })
			onDone()
			onClose()
		} catch (e) {
			setError(errorText(e, i18n))
			setBusy(false)
		}
	}
	const title = t("inv.regroupTitle")
	return (
		<Dialog open onOpenChange={(_, d) => { if (!d.open && !busy) onClose() }}>
			<DialogSurface style={{ maxWidth: 480 }} aria-label={title} data-regroup={info.id}>
				<DialogBody>
					<DialogTitle>{title}</DialogTitle>
					<DialogContent className={styles.form}>
						<IdText id={peerText(r.peer)} peer />
						{config === undefined && !error ? <Spinner size="tiny" /> : null}
						{config ? (
							<Field label={t("inv.regroupLabel")}>
								<div className={styles.checks}>
									{config.groups.map((g) => (
										<Checkbox key={g} checked={chosen.includes(g)} onChange={(_, d) => setChosen((l) => d.checked ? [...l, g] : l.filter((x) => x !== g))}
											label={<><PeopleTeamRegular style={{ verticalAlign: "-2px" }} /> {g} <Caption1 className={styles.hint}>{groupHelp(groups, g) || t("inv.groupNoMethods")}</Caption1></>} />
									))}
								</div>
							</Field>
						) : null}
						{config && groupsTaken(before, chosen) ? <Body1 data-regroup-taken="">{t("inv.regroupTaken")}</Body1> : null}
						{problem ? <Caption1 className={styles.error}>{t(problem)}</Caption1> : null}
						{error ? <Caption1 role="alert" className={styles.error}><MessageText text={error} /></Caption1> : null}
					</DialogContent>
					<DialogActions>
						<Button onClick={onClose} disabled={busy}>{t("signing.cancel")}</Button>
						<Button className={styles.action} appearance="primary" icon={busy ? <Spinner size="extra-tiny" /> : <PeopleTeamRegular />}
							disabled={!config || !!problem || same || busy} onClick={() => void save()}>
							{t("inv.regroup")}
						</Button>
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}
