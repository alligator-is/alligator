import { createDarkTheme, createLightTheme, type BrandVariants, type Theme } from "@fluentui/react-components"

/**
 * Green brand ramp of the app: CSS `green`
 * (`#008000`) as shade 80, the shade Fluent uses for primary buttons, selected tabs and resize handles.
 * Matches the green of the Alligator icon.
 */
export const ALLIGATOR_BRAND: BrandVariants = {
	10: "#041004",
	20: "#062306",
	30: "#063206",
	40: "#044404",
	50: "#005700",
	60: "#006600",
	70: "#007300",
	80: "#008000",
	90: "#009e00",
	100: "#0eaf0e",
	110: "#22bf22",
	120: "#3bce3b",
	130: "#65d265",
	140: "#8cde8c",
	150: "#b1ecb1",
	160: "#d8f8d8",
}

export const lightTheme: Theme = createLightTheme(ALLIGATOR_BRAND)

/**
 * Dark theme (the default of the app). On dark backgrounds Fluent's brand foregrounds need lighter
 * shades to stay readable (links, selected tab text, focus): the adjustment Fluent's docs give for
 * custom brands.
 */
export const darkTheme: Theme = {
	...createDarkTheme(ALLIGATOR_BRAND),
	colorBrandForeground1: ALLIGATOR_BRAND[110],
	colorBrandForeground2: ALLIGATOR_BRAND[120],
	colorBrandForegroundLink: ALLIGATOR_BRAND[120],
	colorBrandForegroundLinkHover: ALLIGATOR_BRAND[130],
	colorCompoundBrandForeground1: ALLIGATOR_BRAND[110],
	colorCompoundBrandStroke: ALLIGATOR_BRAND[110],
	colorNeutralForeground2BrandSelected: ALLIGATOR_BRAND[120],
	colorNeutralForeground2BrandHover: ALLIGATOR_BRAND[120],
}
