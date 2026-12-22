import { makeStyles, mergeClasses, shorthands, type FluentProviderCustomStyleHooks } from "@fluentui/react-components"
import { LOOK } from "@/lib/look"

/** Keyboard focus like the rest of the site: a 3px black ring with a gap, greenyellow inside. */
const focusRing = {
	outlineWidth: "3px",
	outlineStyle: "solid",
	outlineColor: LOOK.black,
	outlineOffset: "2px",
	boxShadow: "none",
	backgroundColor: LOOK.hover,
	color: LOOK.black,
} as const

/** Buttons of the old site: black, white bold text, square, greenyellow on hover. */
const useButton = makeStyles({
	root: {
		backgroundColor: LOOK.black,
		color: LOOK.white,
		fontFamily: "inherit",
		fontSize: "inherit",
		lineHeight: "inherit",
		fontWeight: 700,
		minWidth: "auto",
		...shorthands.borderWidth("0"),
		...shorthands.borderRadius("0"),
		...shorthands.padding("0.3em", "2em"),
		":hover": { backgroundColor: LOOK.hover, color: LOOK.black },
		":hover:active": { backgroundColor: LOOK.hover, color: LOOK.black },
		":focus-visible": focusRing,
		"&[data-fui-focus-visible]": focusRing,
	},
	small: {
		...shorthands.padding("0.1em", "0.6em"),
		gap: "0.3em",
	},
	icon: {
		color: "inherit",
		fontSize: "1em",
		width: "auto",
		height: "auto",
	},
})

/** Inputs of the old site: black with white bold text; greenyellow with black text while focused. */
const useInput = makeStyles({
	root: {
		backgroundColor: LOOK.black,
		color: LOOK.white,
		fontFamily: "inherit",
		fontSize: "inherit",
		lineHeight: "inherit",
		fontWeight: 700,
		minHeight: "2.2em",
		...shorthands.borderWidth("0"),
		...shorthands.borderRadius("0"),
		...shorthands.padding("0", "0.5em"),
		"::after": { display: "none" },
		":focus-within": {
			backgroundColor: LOOK.hover,
			color: LOOK.black,
			outlineWidth: "3px",
			outlineStyle: "solid",
			outlineColor: LOOK.black,
			outlineOffset: "2px",
		},
	},
	input: {
		color: "inherit",
		fontFamily: "inherit",
		fontSize: "inherit",
		fontWeight: 700,
		backgroundColor: "transparent",
		"::placeholder": { color: "inherit", opacity: 0.75 },
	},
	contentBefore: {
		color: "inherit",
		display: "flex",
	},
})

/** Labels bold, like the old site. */
const useLabel = makeStyles({
	root: {
		fontFamily: "inherit",
		fontSize: "inherit",
		lineHeight: "inherit",
		fontWeight: 700,
		color: "inherit",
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
