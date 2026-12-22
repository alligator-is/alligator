import { makeStyles, mergeClasses, shorthands, type FluentProviderCustomStyleHooks } from "@fluentui/react-components"
import { LOOK } from "@/lib/look"

/** Keyboard focus like the rest of the site: a lime ring with a small gap. */
const focusRing = {
	outlineWidth: "2px",
	outlineStyle: "solid",
	outlineColor: LOOK.accent,
	outlineOffset: "2px",
	boxShadow: "none",
} as const

/** Buttons: quiet outline on the dark page, brighter on hover. */
const useButton = makeStyles({
	root: {
		backgroundColor: "transparent",
		color: LOOK.text,
		fontFamily: "inherit",
		fontSize: "inherit",
		lineHeight: "inherit",
		fontWeight: 600,
		minWidth: "auto",
		...shorthands.border("1px", "solid", LOOK.borderStrong),
		...shorthands.borderRadius("8px"),
		...shorthands.padding("0.35em", "1.2em"),
		":hover": { backgroundColor: LOOK.raisedHover, color: LOOK.strong, ...shorthands.borderColor(LOOK.muted) },
		":hover:active": { backgroundColor: LOOK.raisedHover, color: LOOK.strong, ...shorthands.borderColor(LOOK.muted) },
		":focus-visible": focusRing,
		"&[data-fui-focus-visible]": focusRing,
	},
	small: {
		fontSize: "0.8rem",
		fontWeight: 500,
		color: LOOK.muted,
		...shorthands.borderRadius("6px"),
		...shorthands.padding("0.15em", "0.6em"),
		gap: "0.35em",
	},
	icon: {
		color: "inherit",
		fontSize: "1em",
		width: "auto",
		height: "auto",
	},
})

/** Inputs: a raised field with a lime frame while focused. */
const useInput = makeStyles({
	root: {
		backgroundColor: LOOK.raised,
		color: LOOK.text,
		fontFamily: "inherit",
		fontSize: "inherit",
		lineHeight: "inherit",
		minHeight: "2.5em",
		...shorthands.border("1px", "solid", LOOK.borderStrong),
		...shorthands.borderRadius("8px"),
		...shorthands.padding("0", "0.7em"),
		"::after": { display: "none" },
		":hover": { ...shorthands.borderColor(LOOK.muted) },
		":focus-within": {
			...shorthands.borderColor(LOOK.accent),
			outlineWidth: "2px",
			outlineStyle: "solid",
			outlineColor: LOOK.accent,
			outlineOffset: "1px",
		},
	},
	input: {
		color: "inherit",
		fontFamily: "inherit",
		fontSize: "inherit",
		backgroundColor: "transparent",
		"::placeholder": { color: LOOK.muted, opacity: 1 },
	},
	contentBefore: {
		color: LOOK.muted,
		display: "flex",
	},
})

/** Labels in the strong text colour. */
const useLabel = makeStyles({
	root: {
		fontFamily: "inherit",
		fontSize: "0.9em",
		lineHeight: "inherit",
		fontWeight: 600,
		color: LOOK.strong,
	},
})

type Slot = { className?: string } | undefined
type ButtonState = { root: Slot; icon?: Slot; size?: string }
type InputState = { root: Slot; input: Slot; contentBefore?: Slot }
type LabelState = { root: Slot }

function addClass(slot: Slot, ...classes: (string | false | undefined)[]) {
	if (slot) slot.className = mergeClasses(slot.className, ...classes)
}

/** Restyles every Fluent component of these kinds (FluentProvider `customStyleHooks_unstable`). */
export const STYLE_HOOKS: FluentProviderCustomStyleHooks = {
	useButtonStyles_unstable: (state) => {
		const s = useButton()
		const b = state as ButtonState
		addClass(b.root, s.root, b.size === "small" && s.small)
		addClass(b.icon, s.icon)
	},
	useInputStyles_unstable: (state) => {
		const s = useInput()
		const i = state as InputState
		addClass(i.root, s.root)
		addClass(i.input, s.input)
		addClass(i.contentBefore, s.contentBefore)
	},
	useLabelStyles_unstable: (state) => {
		const s = useLabel()
		addClass((state as LabelState).root, s.root)
	},
}
