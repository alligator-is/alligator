/**
 * The groups of a node (SPEC 8.6) in Access: cards with their rights as chips, and an editor with one
 * field "Rights" that suggests methods and areas (`chat.*`) while typing, plus quick picks below it.
 * Stored with `admin.groups.set` on the node: methods and prefixes apart.
 */
import { useEffect, useMemo, useState } from "react"
import {
	Badge, Button, Caption1, Field, Input, makeStyles, mergeClasses, Tag, TagPicker, TagPickerControl, TagPickerGroup, TagPickerInput,
	TagPickerList, TagPickerOption, Text, tokens,
} from "@fluentui/react-components"
import { AddRegular, DeleteRegular, EditRegular, PeopleTeamRegular, WarningRegular } from "@fluentui/react-icons"
import { NetworkServiceIdentity, type NodeEntry } from "../core/identities.ts"
import { groups as readGroups, mergeGroups, parseRight, rightSuggestions, rightText, splitRights, validGroupName, type Group, type Right } from "../services/admin-forms.ts"
import { useService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { useAction } from "./access-panels.tsx"
import { ConfirmButton } from "./node-view.tsx"

const useStyles = makeStyles({
	root: { display: "flex", flexDirection: "column", gap: "10px" },
	hint: { color: tokens.colorNeutralForeground3 },
	grid: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: "8px" },
	card: {
		display: "flex", flexDirection: "column", gap: "6px", padding: "10px 12px", borderRadius: tokens.borderRadiusLarge,
		border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground2,
	},
	cardHead: { display: "flex", alignItems: "center", gap: "8px" },
	grow: { flexGrow: 1, minWidth: 0 },
	tags: { display: "flex", flexWrap: "wrap", gap: "4px" },
	editor: {
		display: "flex", flexDirection: "column", gap: "10px", padding: "12px 14px", borderRadius: tokens.borderRadiusLarge,
		border: `1px solid ${tokens.colorBrandStroke1}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
	},
	picks: { display: "flex", flexWrap: "wrap", gap: "4px", alignItems: "center" },
	actions: { display: "flex", gap: "8px", justifyContent: "flex-end" },
	mono: { fontFamily: tokens.fontFamilyMonospace },
	uneven: {
		display: "flex", alignItems: "center", gap: "6px", padding: "4px 6px", borderRadius: tokens.borderRadiusMedium,
		backgroundColor: tokens.colorPaletteYellowBackground1, color: tokens.colorPaletteDarkOrangeForeground1,
	},
	option: { display: "flex", alignItems: "baseline", gap: "12px", width: "100%", minWidth: 0 },
	newCard: {
		display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", minHeight: "64px", cursor: "pointer",
		borderRadius: tokens.borderRadiusLarge, border: `1px dashed ${tokens.colorNeutralStroke1}`, color: tokens.colorNeutralForeground2,
		backgroundColor: "transparent", fontSize: tokens.fontSizeBase300,
		":hover": { backgroundColor: tokens.colorNeutralBackground1Hover, color: tokens.colorBrandForeground1 },
	},
})

type Form = { name: string, rights: Right[], isNew: boolean }

const rightsOf = (g: Group): Right[] => [...g.rights.map((value): Right => ({ kind: "method", value })), ...g.prefixes.map((value): Right => ({ kind: "prefix", value }))]

/** How many of the known methods a set of rights covers. */
function covered(methods: string[], rights: Right[]): number {
	return methods.filter((m) => rights.some((r) => r.kind === "method" ? r.value === m : m.startsWith(r.value))).length
}

/** A right as a chip: areas (`chat.*`) in the brand color, methods plain. */
function RightTag({ right }: { right: Right }) {
	const styles = useStyles()
	return <Badge size="medium" appearance={right.kind === "prefix" ? "tint" : "outline"} color={right.kind === "prefix" ? "brand" : "informative"} className={styles.mono}>{rightText(right)}</Badge>
}

/** The field "Rights": chips, typing with suggestions; Enter takes the first one. */
export function RightsPicker({ methods, value, onChange }: { methods: string[], value: Right[], onChange: (v: Right[]) => void }) {
	const t = useText()
	const styles = useStyles()
	const [query, setQuery] = useState("")
	const [open, setOpen] = useState(false)
	const options = rightSuggestions(methods, query, value, 14)
	const selected = value.map(rightText)
	const describe = (r: Right) => r.kind === "prefix"
		? t("groups.area", { n: methods.filter((m) => m.startsWith(r.value)).length })
		: methods.includes(r.value) ? t("groups.method") : t("groups.unknownMethod")
	return (
		<TagPicker positioning={{ matchTargetSize: "width", position: "below", align: "start" }} open={open} onOpenChange={(_, d) => setOpen(d.open)} selectedOptions={selected} onOptionSelect={(_, d) => {
			const next = d.selectedOptions.map(parseRight).filter((r): r is Right => r !== undefined)
			onChange(next)
			setQuery("")
		}}>
			<TagPickerControl data-rights-picker="">
				<TagPickerGroup aria-label={t("groups.rights")}>
					{value.map((r) => (
						<Tag key={rightText(r)} value={rightText(r)} shape="rounded" size="small" className={styles.mono}
							appearance={r.kind === "prefix" ? "brand" : "outline"}>{rightText(r)}</Tag>
					))}
				</TagPickerGroup>
				<TagPickerInput aria-label={t("groups.rights")} data-rights-input="" value={query} placeholder={value.length ? "" : t("groups.rightsPlaceholder")}
					onChange={(e) => { setQuery(e.target.value); setOpen(true) }} />
			</TagPickerControl>
			<TagPickerList style={{ maxHeight: 300, overflowY: "auto" }}>
				{options.length === 0
					? <Caption1 className={styles.hint} style={{ padding: "6px 10px" }}>{t("groups.noSuggestion")}</Caption1>
					: options.map((r) => (
						<TagPickerOption key={rightText(r)} value={rightText(r)} text={rightText(r)} data-right={rightText(r)}>
							<span className={styles.option}>
								<span className={mergeClasses(styles.mono, styles.grow)}>{rightText(r)}</span>
								<Caption1 className={styles.hint}>{describe(r)}</Caption1>
							</span>
						</TagPickerOption>
					))}
			</TagPickerList>
		</TagPicker>
	)
}

/**
 * The groups of the network, to create, change and delete: a permission carries only a group's name, so
 * every change goes to all connected nodes (those that answer `admin.groups.*`). A group missing or
 * different on a node is marked, with one click to make it the same everywhere.
 */
export function GroupsEditor({ nodes, methods, nameOf }: { nodes: NodeEntry[], methods: string[], nameOf: (n: NodeEntry) => string }) {
	const styles = useStyles()
	const t = useText()
	const network = useService(NetworkServiceIdentity)
	const action = useAction()
	const [byNode, setByNode] = useState<Record<number, Group[]>>()
	const [form, setForm] = useState<Form>()
	const key = nodes.map((n) => n.id).join(",")
	const load = async () => {
		const lists = await Promise.all(nodes.map((n) => network.call(n.id, "admin.groups.ls", []).then((v) => [n.id, readGroups(v)] as const, () => undefined)))
		setByNode(Object.fromEntries(lists.filter((x): x is readonly [number, Group[]] => x !== undefined)))
	}
	// eslint-disable-next-line react-hooks/exhaustive-deps
	useEffect(() => { void load() }, [key])
	const known = useMemo(() => [...new Set(methods.filter((m) => !m.startsWith("$")))].sort(), [methods])
	const managed = nodes.filter((n) => byNode?.[n.id] !== undefined)
	if (nodes.length === 0) return <Caption1 className={styles.hint}>{t("groups.noNode")}</Caption1>
	if (byNode && managed.length === 0) return <Caption1 className={styles.hint}>{t("groups.noAdmin")}</Caption1>
	const list = mergeGroups(byNode ?? {})
	const names = (ids: number[]) => ids.map((id) => nodes.find((n) => n.id === id)).filter((n): n is NodeEntry => !!n).map(nameOf).join(", ")
	const setAll = (name: string, rights: string[], prefixes: string[], ids = managed.map((n) => n.id)) =>
		Promise.all(ids.map((id) => network.call(id, "admin.groups.set", [name, rights, prefixes])))
	const nameTaken = !!form?.isNew && list.some((g) => g.name === form.name.trim())
	const nameError = form && form.name.trim() && !validGroupName(form.name) ? t("groups.nameInvalid") : nameTaken ? t("groups.nameTaken") : undefined
	// quick picks: the nodes' own methods first, then the top areas (admin.*, node.*, chat.*)
	const own = (r: Right) => !r.value.startsWith("admin.") && !r.value.startsWith("node.")
	const picks = form ? rightSuggestions(known, "", form.rights, 200)
		.filter((r) => r.kind === "prefix" ? r.value.split(".").length === 2 : own(r))
		.sort((a, b) => Number(own(b)) - Number(own(a)) || Number(a.kind === "prefix") - Number(b.kind === "prefix"))
		.slice(0, 8) : []
	const save = () => form && void action.run("groups.saved",
		() => { const { rights, prefixes } = splitRights(form.rights); return setAll(form.name.trim(), rights, prefixes) },
		() => { setForm(undefined); return load() })
	const editor = form ? (
		<div className={styles.editor} data-group-editor="">
			<Field label={t("groups.name")} validationMessage={nameError} validationState={nameError ? "error" : "none"}>
				<Input value={form.name} disabled={!form.isNew} placeholder={t("groups.namePlaceholder")} autoFocus={form.isNew}
					onChange={(_, d) => setForm({ ...form, name: d.value })} />
			</Field>
			<Field label={t("groups.rights")} hint={t("groups.rightsHelp")}>
				<RightsPicker methods={known} value={form.rights} onChange={(rights) => setForm({ ...form, rights })} />
			</Field>
			{picks.length > 0 ? (
				<div className={styles.picks}>
					<Caption1 className={styles.hint}>{t("groups.picks")}</Caption1>
					{picks.map((r) => (
						<Button key={rightText(r)} size="small" appearance="subtle" icon={<AddRegular />} className={styles.mono}
							onClick={() => setForm({ ...form, rights: [...form.rights, r] })}>{rightText(r)}</Button>
					))}
				</div>
			) : null}
			<Caption1 className={styles.hint}>
				{form.rights.length === 0 ? t("groups.coversNone") : t("groups.covers", { n: covered(known, form.rights), all: known.length })}
			</Caption1>
			<div className={styles.actions}>
				<Button onClick={() => setForm(undefined)}>{t("signing.cancel")}</Button>
				<Button appearance="primary" disabled={!form.name.trim() || !!nameError || form.rights.length === 0 || action.busy} onClick={save}>{t("groups.save")}</Button>
			</div>
		</div>
	) : null
	return (
		<div className={styles.root}>
			<Caption1 className={styles.hint}>{t("groups.netHint", { n: managed.length })}</Caption1>
			{form?.isNew ? editor : null}
			<div className={styles.grid}>
				{list.map((g) => form && !form.isNew && form.name === g.name ? null : (
					<div key={g.name} className={styles.card} data-group={g.name}>
						<div className={styles.cardHead}>
							<PeopleTeamRegular />
							<Text weight="semibold" className={styles.grow} truncate wrap={false}>{g.name}</Text>
							<Button size="small" appearance="subtle" icon={<EditRegular />} aria-label={t("groups.edit")} title={t("groups.edit")}
								onClick={() => setForm({ name: g.name, rights: rightsOf(g), isNew: false })} />
							<ConfirmButton size="small" appearance="subtle" icon={<DeleteRegular />} disabled={action.busy}
								onConfirm={() => void action.run("groups.removed", () => Promise.all(g.on.map((id) => network.call(id, "admin.groups.remove", [g.name]))), load)}>
								{t("view.remove")}
							</ConfirmButton>
						</div>
						<div className={styles.tags}>
							{rightsOf(g).length === 0 ? <Caption1 className={styles.hint}>{t("groups.empty")}</Caption1> : rightsOf(g).map((r) => <RightTag key={rightText(r)} right={r} />)}
						</div>
						{g.missing.length + g.differs.length > 0 ? (
							<div className={styles.uneven} data-group-uneven="">
								<WarningRegular />
								<Caption1 className={styles.grow}>
									{[g.missing.length ? t("groups.missingOn", { nodes: names(g.missing) }) : "", g.differs.length ? t("groups.differsOn", { nodes: names(g.differs) }) : ""].filter(Boolean).join(" · ")}
								</Caption1>
								<Button size="small" appearance="subtle" disabled={action.busy}
									onClick={() => void action.run("groups.copied", () => setAll(g.name, g.rights, g.prefixes, [...g.missing, ...g.differs]), load)}>
									{t("groups.makeSame")}
								</Button>
							</div>
						) : null}
					</div>
				))}
				{!form ? (
					<button type="button" className={styles.newCard} onClick={() => setForm({ name: "", rights: [], isNew: true })}>
						<AddRegular />{t("groups.new")}
					</button>
				) : null}
			</div>
			{form && !form.isNew ? editor : null}
		</div>
	)
}
