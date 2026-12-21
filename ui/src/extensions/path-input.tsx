/**
 * Input for a path with a button that opens the system dialog (folder, file to open or to save). The
 * path can still be typed; without the Rust part (browser preview) the button does nothing.
 */
import { Button, Input, Tooltip, type InputProps } from "@fluentui/react-components"
import { FolderOpenRegular } from "@fluentui/react-icons"
import { RunServiceIdentity, type PathFilter, type PickKind } from "../core/identities.ts"
import { useOptionalService } from "../shell/use-store.ts"
import { useText } from "../shell/Shell.tsx"

/** File types for `node.json`. */
export const NODE_JSON: PathFilter = ["node.json", ["json"]]

export type PathInputProps = Omit<InputProps, "contentAfter" | "value"> & {
	value: string
	/** Folder, existing file or file to save to. */
	kind: PickKind
	/** File types shown in the dialog. */
	filter?: PathFilter
	/** The chosen path (the input is not changed by itself). */
	onPick: (path: string) => void
}

export function PathInput({ kind, filter, onPick, ...props }: PathInputProps) {
	const t = useText()
	const run = useOptionalService(RunServiceIdentity)
	const label = t(kind === "folder" ? "path.browseFolder" : "path.browseFile")
	const browse = async () => {
		const p = await run?.pickPath(kind, props.value, filter).catch(() => undefined)
		if (p) onPick(p)
	}
	return (
		<Input {...props}
			contentAfter={run ? (
				<Tooltip content={label} relationship="label">
					<Button size="small" appearance="transparent" icon={<FolderOpenRegular />} disabled={props.disabled} onClick={() => void browse()} />
				</Tooltip>
			) : undefined} />
	)
}
