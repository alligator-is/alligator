/**
 * Button "Create backup" for a root file: the user chooses a folder, the Rust part copies the
 * encrypted root file with its `.id` and `.revocations` there and compares the copies. No
 * passphrase is needed; afterwards the user is asked to keep the passphrase apart and to unlock
 * the copy once as a test.
 */
import { Button, Tooltip } from "@fluentui/react-components"
import { SaveRegular } from "@fluentui/react-icons"
import { NotificationServiceIdentity, RunServiceIdentity, SigningServiceIdentity, type RootBackup } from "../core/identities.ts"
import { useOptionalService, useService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"
import { joinPath } from "../services/first-network.ts"

export type RootBackupButtonProps = {
	size?: "small" | "medium" | "large"
	appearance?: "secondary" | "primary" | "outline" | "subtle" | "transparent"
	disabled?: boolean
	/** Path of the root file. */
	root: string
	/** Only the icon with a tooltip. */
	iconOnly?: boolean
	/** Called with the backup and the path of the copied root file. */
	onDone?: (backup: RootBackup, copy: string) => void
}

export function RootBackupButton({ root, iconOnly, onDone, size, appearance, disabled }: RootBackupButtonProps) {
	const t = useText()
	const signing = useService(SigningServiceIdentity)
	const run = useOptionalService(RunServiceIdentity)
	const notifications = useOptionalService(NotificationServiceIdentity)
	const backup = async () => {
		const dir = await run?.pickPath("folder").catch(() => undefined)
		if (!dir) return
		const done = await signing.backup(root, dir).catch(() => undefined)
		if (!done) return
		notifications?.notify({
			intent: "success",
			title: t("backup.done", { count: done.files.length, dir: done.dir }),
			body: t("backup.next"),
		})
		onDone?.(done, joinPath(done.dir, done.files[0]!))
	}
	const button = (
		<Button size={size} appearance={appearance} icon={<SaveRegular />} disabled={disabled || !root.trim() || !run} onClick={(e) => { e.stopPropagation(); void backup() }}>
			{iconOnly ? undefined : t("backup.create")}
		</Button>
	)
	return iconOnly ? <Tooltip content={t("backup.create")} relationship="label">{button}</Tooltip> : button
}
