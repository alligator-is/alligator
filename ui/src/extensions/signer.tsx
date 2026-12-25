/** Signing with a master key from any view: an unlocked one, else a small dialog for its file and passphrase. */
import { useEffect, useState } from "react"
import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field } from "@fluentui/react-components"
import { SignatureRegular } from "@fluentui/react-icons"
import { SettingsServiceIdentity, SigningServiceIdentity, type RootInfo } from "../core/identities.ts"
import { LAST_ROOT_KEY } from "../services/signing-forms.ts"
import { useOptionalService, useService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { SecretInput } from "./node-view.tsx"
import { PathInput } from "./path-input.tsx"

/**
 * A root for signing: an unlocked one (the one of `rootId` if given), else the passphrase dialog for the
 * root file used last. `dialog` must be rendered by the caller.
 */
export function useSigner() {
	const signing = useService(SigningServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const [pending, setPending] = useState<{ rootId?: string, then: (root: RootInfo) => void }>()
	const withRoot = (then: (root: RootInfo) => void, rootId?: string) => {
		const last = settings?.get<string>(LAST_ROOT_KEY, "")
		const roots = signing.roots.get()
		const root = rootId ? roots.find((r) => r.rootId === rootId) : roots.find((r) => r.path === last) ?? roots.find((r) => r.path === signing.selected.get()) ?? roots[0]
		if (root) then(root)
		else setPending({ rootId, then })
	}
	const dialog = (
		<UnlockDialog open={pending !== undefined} rootId={pending?.rootId} onClose={() => setPending(undefined)}
			onUnlocked={(root) => { const p = pending; setPending(undefined); settings?.set(LAST_ROOT_KEY, root.path); p?.then(root) }} />
	)
	return { withRoot, dialog }
}

/** Small dialog: the master key file (the last one suggested) and its passphrase, sent once to the Rust part. */
function UnlockDialog({ open, rootId, onClose, onUnlocked }: { open: boolean, rootId?: string, onClose: () => void, onUnlocked: (root: RootInfo) => void }) {
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const settings = useOptionalService(SettingsServiceIdentity)
	const [path, setPath] = useState("")
	const [pass, setPass] = useState("")
	const [busy, setBusy] = useState(false)
	const [failed, setFailed] = useState<string>()
	useEffect(() => { if (open) setPath(settings?.get<string>(LAST_ROOT_KEY, "") ?? "") }, [open, settings])
	const close = () => { setPass(""); setFailed(undefined); onClose() }
	const unlock = async () => {
		const p = pass
		setPass("")
		setBusy(true)
		setFailed(undefined)
		try {
			const root = await signing.unlock(path.trim(), p)
			if (rootId && root.rootId !== rootId) setFailed(t("access.otherRoot"))
			else onUnlocked(root)
		} catch {
			setFailed(t("signing.passWrong"))
		} finally {
			setBusy(false)
		}
	}
	return (
		<Dialog open={open} onOpenChange={(_, d) => { if (!d.open) close() }}>
			<DialogSurface style={{ maxWidth: 460 }}>
				<DialogBody>
					<DialogTitle>{t("signing.passTitle")}</DialogTitle>
					<DialogContent style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						<Field label={t("signing.rootFile")}>
							<PathInput kind="open" filter={["Root", ["root"]]} value={path} placeholder={"C:\\…\\root-pq.root"} onChange={(_, d) => setPath(d.value)} onPick={setPath} />
						</Field>
						<Field label={t("signing.passphrase")} validationMessage={failed}>
							<SecretInput autoFocus value={pass} onChange={(_, d) => setPass(d.value)}
								onKeyDown={(e) => { if (e.key === "Enter" && pass && path.trim() && !busy) void unlock() }} />
						</Field>
					</DialogContent>
					<DialogActions>
						<Button onClick={close}>{t("signing.cancel")}</Button>
						<Button appearance="primary" icon={<SignatureRegular />} disabled={!pass || !path.trim() || busy} onClick={() => void unlock()}>{t("signing.sign")}</Button>
					</DialogActions>
				</DialogBody>
			</DialogSurface>
		</Dialog>
	)
}
