/**
 * Section "Invitations" of the area "Access" (PLANUNG OF3): those that can still be redeemed, the others on request; each
 * with delete, close and revoke all. What a redemption allows stands at the device (devices-view.tsx).
 */
import { useState } from "react"
import { Badge, Button, Caption1, makeStyles, mergeClasses, Spinner, Switch, Text, tokens } from "@fluentui/react-components"
import { DeleteRegular, LockClosedRegular, PhoneLaptopRegular, ProhibitedRegular, TicketDiagonalRegular } from "@fluentui/react-icons"
import { I18nServiceIdentity, NetworkServiceIdentity, NotificationServiceIdentity, type NodeEntry } from "../core/identities.ts"
import type { Answer } from "../services/device-list.ts"
import { closable, inviteRows, removable, type InviteInfo, type InviteRow } from "../services/invitations.ts"
import { invites } from "../services/invite-watch.ts"
import { errorText } from "../services/network-service.ts"
import { useOptionalService, useService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { HelpButton } from "./help-view.tsx"
import { changed, useNodes } from "./node-answers.ts"
import { ConfirmButton, MessageText, timeText, useNodeName } from "./node-view.tsx"

const useStyles = makeStyles({
	section: { display: "flex", flexDirection: "column", gap: "6px" },
	row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
	grow: { flexGrow: 1, minWidth: 0 },
	hint: { color: tokens.colorNeutralForeground3 },
	under: { color: tokens.colorNeutralForeground3, paddingLeft: "28px" },
	error: { color: tokens.colorPaletteRedForeground1, wordBreak: "break-word", padding: "10px 0" },
	dim: { opacity: 0.6 },
	card: {
		display: "flex", flexDirection: "column", borderRadius: tokens.borderRadiusXLarge, border: `1px solid ${tokens.colorNeutralStroke2}`,
		backgroundColor: tokens.colorNeutralBackground1, padding: "4px 16px",
	},
	item: { display: "flex", flexDirection: "column", gap: "4px", padding: "10px 0", borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, ":last-child": { borderBottom: "none" } },
})

/** Calls a method about an invitation at a node and says how it went; what shows it loads it again. */
export function useInviteAct() {
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const i18n = useOptionalService(I18nServiceIdentity)
	return async (node: number, method: string, args: unknown[], done: string) => {
		try {
			const r = await network.call(node, method, args)
			notifications?.notify({ intent: "success", title: t(done, { n: typeof r === "number" ? r : 0 }) })
		} catch (e) {
			notifications?.notify({ intent: "error", title: t("inv.actionFailed"), body: errorText(e, i18n) })
		}
		changed()
	}
}

function InviteItem({ row, node }: { row: InviteRow, node: NodeEntry }) {
	const styles = useStyles()
	const t = useText()
	const act = useInviteAct()
	const i = row.info
	const n = row.active.length
	const flags = [row.device ? t("inv.flag.device") : "", row.confirm ? t("inv.flag.confirm") : "", row.mutual && !row.device ? t("inv.flag.mutual") : "", i.anywhere ? t("inv.flag.anywhere") : ""].filter(Boolean)
	const state = row.state === "open" ? t("inv.state.open", { n: i.uses, time: timeText(i.expires * 1000) }) : t(`inv.state.${row.state}`)
	const canClose = closable(row) && invites(node, "admin.invites.close")
	return (
		<div className={mergeClasses(styles.item, row.state !== "open" && n === 0 ? styles.dim : undefined)} data-invite={i.id} data-invite-state={row.state}>
			<div className={styles.row}>
				{row.device ? <PhoneLaptopRegular /> : <TicketDiagonalRegular />}
				<Text weight="semibold" className={styles.grow} truncate wrap={false}>{i.label ?? t("inv.unnamed", { id: i.id.slice(0, 6) })}</Text>
				{i.groups.map((g) => <Badge key={g} size="small" appearance="tint">{g}</Badge>)}
				{canClose ? <Button size="small" icon={<LockClosedRegular />} onClick={() => void act(node.id, "admin.invites.close", [i.id], "inv.closed")} data-close="">{t("inv.close")}</Button> : null}
				{n > 1 ? <ConfirmButton size="small" icon={<ProhibitedRegular />} onConfirm={() => void act(node.id, "admin.invites.revoke", [i.id], "inv.revoked")}>{t("inv.revokeAll")}</ConfirmButton> : null}
				{removable(row) ? <ConfirmButton size="small" appearance="subtle" icon={<DeleteRegular />} onConfirm={() => void act(node.id, "admin.invites.remove", [i.id], "inv.removed")}>{t("inv.remove")}</ConfirmButton> : null}
			</div>
			<Caption1 className={styles.under}>{[state, ...(n > 0 ? [t(n === 1 ? "inv.usedByOne" : "inv.usedBy", { n })] : []), ...flags].join(" · ")}</Caption1>
			{closable(row) ? <Caption1 className={styles.under}>{t("inv.revokeCloses")}</Caption1> : null}
		</div>
	)
}

/** The section: the invitations of every node that invites; a node without any to show is left out. */
export function InvitesSection({ answers }: { answers: Map<number, Answer<InviteInfo[]>> }) {
	const styles = useStyles()
	const t = useText()
	const name = useNodeName()
	const i18n = useOptionalService(I18nServiceIdentity)
	const [all, setAll] = useState(false)
	const nodes = useNodes().filter((n) => invites(n, "admin.invites.ls"))
	const now = Date.now() / 1000
	const lists = nodes.flatMap((node) => {
		const a = answers.get(node.id)
		return a ? [{ node, rows: "value" in a ? inviteRows(a.value, now) : [], ...("error" in a ? { error: a.error } : {}) }] : []
	})
	const closed = lists.reduce((n, l) => n + l.rows.filter((r) => r.state !== "open").length, 0)
	const shown = lists.map((l) => ({ ...l, rows: all ? l.rows : l.rows.filter((r) => r.state === "open") })).filter((l) => l.rows.length > 0 || "error" in l)
	return (
		<div className={styles.section} data-access-section="invites">
			<div className={styles.row}>
				<Text weight="semibold" className={styles.grow}>{t("inv.listTitle")}</Text>
				{closed > 0 ? <Switch checked={all} label={t("inv.showClosed", { n: closed })} onChange={(_, d) => setAll(d.checked)} data-invites-all="" /> : null}
				<HelpButton guide="invite" />
			</div>
			{nodes.length === 0 ? <Caption1 className={styles.hint}>{t("inv.noNode")}</Caption1>
				: lists.length === 0 ? <Spinner size="tiny" />
					: shown.length === 0 ? <Caption1 className={styles.hint}>{t("inv.noneOpen")}</Caption1> : null}
			{shown.map(({ node, rows, error }) => (
				<div key={node.id} className={styles.section} data-node-invites={node.peer}>
					{nodes.length > 1 ? <Caption1 className={styles.hint}>{name(node)}</Caption1> : null}
					<div className={styles.card}>
						{error === undefined ? null : <Caption1 className={styles.error}><MessageText text={errorText(error, i18n)} /></Caption1>}
						{rows.map((r) => <InviteItem key={r.info.id} row={r} node={node} />)}
					</div>
				</div>
			))}
		</div>
	)
}
