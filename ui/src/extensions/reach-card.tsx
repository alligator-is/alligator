/**
 * How a node is reached and gets out (PLANUNG OF7): its addresses, browsers over WebSocket, an own
 * certificate and the proxy. Goes into `node.json` on the computer of the node, not over the network (SPEC 11.4).
 */
import { Caption1, Field, Input, Radio, RadioGroup, Subtitle2, Switch, Textarea, tokens } from "@fluentui/react-components"
import type { ConfigIssue, PathFilter } from "../core/identities.ts"
import { issuesOf, onlyQuic, reachUnused, type ProxyMode, type ReachForm } from "../services/reach-form.ts"
import { useText } from "../shell/Shell.tsx"
import { useViewStyles } from "./node-view.tsx"
import { PathInput } from "./path-input.tsx"

const PEM: PathFilter = ["PEM", ["pem", "crt", "cer", "key"]]

/** `here`: connected at the node itself; else only to read. */
export function ReachCard({ className, form, issues, here, onChange }: {
	className: string, form: ReachForm, issues: ConfigIssue[], here: boolean, onChange: (patch: Partial<ReachForm>) => void
}) {
	const view = useViewStyles()
	const t = useText()
	const unused = reachUnused(form)
	const list = (key: "listen" | "origins" | "proxies", placeholder: string) => (
		<Field label={t(`config.reach.${key}`)} hint={t(`config.reach.${key}Hint`)} validationMessage={issuesOf(issues, key, t)}>
			<Textarea value={form[key]} disabled={!here} rows={2} resize="vertical" placeholder={placeholder} spellCheck={false} data-reach={key}
				textarea={{ style: { fontFamily: tokens.fontFamilyMonospace } }} onChange={(_, d) => onChange({ [key]: d.value })} />
		</Field>
	)
	const file = (key: "cert" | "key", placeholder: string) => (
		<Field label={t(`config.reach.${key}`)}>
			<PathInput kind="open" filter={PEM} value={form[key]} disabled={!here} placeholder={placeholder} data-reach={key} onChange={(_, d) => onChange({ [key]: d.value })} onPick={(p) => onChange({ [key]: p })} />
		</Field>
	)
	const others = issuesOf(issues, undefined, t)
	const tls = issuesOf(issues, "tls", t)
	return (
		<div className={className} data-config-group="reach">
			<Subtitle2>{t("config.group.reach")}</Subtitle2>
			<Caption1 className={view.hint}>{t(here ? "config.reach.hint" : "config.reach.onlyHere")}</Caption1>
			{list("listen", "/ip4/0.0.0.0/tcp/4100")}
			{onlyQuic(form) ? <Caption1 data-reach-hint="quic">{t("config.reach.onlyQuic")}</Caption1> : null}
			{list("origins", "https://example.org")}
			{unused.ws ? <Caption1 data-reach-hint="ws">{t("config.reach.noWs")}</Caption1> : null}
			{list("proxies", "127.0.0.1")}
			<Field hint={t("config.reach.tlsHint")}>
				<Switch checked={form.tls} disabled={!here} label={t("config.reach.tls")} data-reach="tls" onChange={(_, d) => onChange({ tls: d.checked })} />
			</Field>
			{form.tls ? <>
				{file("cert", "cert.pem")}
				{file("key", "key.pem")}
				{unused.tls ? <Caption1 data-reach-hint="tls">{t("config.reach.noTls")}</Caption1> : null}
				{tls ? <Caption1 role="alert" className={view.error} data-reach-error="tls">{tls}</Caption1> : null}
			</> : null}
			<Field label={t("config.reach.proxy")} validationMessage={issuesOf(issues, "proxy", t)}>
				<RadioGroup value={form.proxy} disabled={!here} data-reach="proxy" onChange={(_, d) => onChange({ proxy: d.value as ProxyMode })}>
					{(["system", "none", "own"] as const).map((v) => <Radio key={v} value={v} label={t(`config.reach.proxy.${v}`)} />)}
				</RadioGroup>
			</Field>
			{form.proxy === "own" ? (
				<Input value={form.proxyUrl} disabled={!here} placeholder="http://proxy.example:3128" aria-label={t("config.reach.proxy")} spellCheck={false} data-reach="proxyUrl"
					onChange={(_, d) => onChange({ proxyUrl: d.value })} />
			) : null}
			{others ? <Caption1 role="alert" className={view.error}>{others}</Caption1> : null}
		</div>
	)
}
