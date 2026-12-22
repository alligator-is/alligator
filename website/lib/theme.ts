import { createDarkTheme, type BrandVariants, type Theme } from "@fluentui/react-components"
import { LOOK } from "./look"

/** Brand ramp from the dark green of the app icon to the lime accent. */
const RAMP: BrandVariants = {
	10: "#050b07", 20: "#0b1a10", 30: "#112718", 40: "#163420", 50: "#1b4228", 60: "#215131", 70: "#2a6339", 80: "#3a7a3f",
	90: "#4f9343", 100: "#66aa48", 110: "#7fc04f", 120: "#a3e05a", 130: "#b4e874", 140: "#c5ef91", 150: "#d7f5b1", 160: "#e9fad3",
}

/** Type ramp in rem around the body text (Fluent's 300 = 1rem). */
const TYPE = {
	fontSizeBase100: "0.75rem", lineHeightBase100: "1.5",
	fontSizeBase200: "0.85rem", lineHeightBase200: "1.5",
	fontSizeBase300: "1rem", lineHeightBase300: "1.6",
	fontSizeBase400: "1.1rem", lineHeightBase400: "1.5",
	fontSizeBase500: "1.25rem", lineHeightBase500: "1.4",
	fontSizeBase600: "1.5rem", lineHeightBase600: "1.3",
	fontSizeHero700: "1.8rem", lineHeightHero700: "1.25",
	fontSizeHero800: "2.2rem", lineHeightHero800: "1.2",
	fontSizeHero900: "2.8rem", lineHeightHero900: "1.1",
	fontSizeHero1000: "3.4rem", lineHeightHero1000: "1.05",
}

const ROUND = {
	borderRadiusNone: "0", borderRadiusSmall: "4px", borderRadiusMedium: "8px", borderRadiusLarge: "10px",
	borderRadiusXLarge: "12px", borderRadiusCircular: "10000px",
}

const base = createDarkTheme(RAMP)

/** The Fluent theme of the site: dark green, lime accent, system sans-serif. */
export const THEME: Theme = {
	...base,
	...TYPE,
	...ROUND,
	fontFamilyBase: LOOK.font,
	fontFamilyMonospace: LOOK.mono,
	fontFamilyNumeric: LOOK.font,
	colorNeutralForeground1: LOOK.text,
	colorNeutralForeground1Hover: LOOK.strong,
	colorNeutralForeground1Pressed: LOOK.strong,
	colorNeutralForeground2: LOOK.text,
	colorNeutralForeground2Hover: LOOK.strong,
	colorNeutralForeground2Pressed: LOOK.strong,
	colorNeutralForeground3: LOOK.muted,
	colorNeutralForeground4: LOOK.muted,
	colorNeutralForegroundOnBrand: LOOK.onAccent,
	colorNeutralBackground1: LOOK.bg,
	colorNeutralBackground1Hover: LOOK.raisedHover,
	colorNeutralBackground1Pressed: LOOK.raisedHover,
	colorNeutralBackground2: LOOK.raised,
	colorNeutralBackground3: LOOK.raised,
	colorSubtleBackgroundHover: LOOK.raisedHover,
	colorSubtleBackgroundPressed: LOOK.raisedHover,
	colorBrandBackground: LOOK.accent,
	colorBrandBackgroundHover: LOOK.accentHover,
	colorBrandBackgroundPressed: LOOK.accentHover,
	colorBrandForeground1: LOOK.accent,
	colorBrandForeground2: LOOK.accentHover,
	colorBrandForegroundLink: LOOK.accent,
	colorBrandForegroundLinkHover: LOOK.accentHover,
	colorBrandForegroundLinkPressed: LOOK.accentHover,
	colorBrandStroke1: LOOK.accent,
	colorCompoundBrandStroke: LOOK.accent,
	colorCompoundBrandStrokeHover: LOOK.accentHover,
	colorCompoundBrandStrokePressed: LOOK.accentHover,
	colorNeutralStroke1: LOOK.borderStrong,
	colorNeutralStroke1Hover: LOOK.muted,
	colorNeutralStroke1Pressed: LOOK.muted,
	colorNeutralStroke2: LOOK.border,
	colorNeutralStrokeAccessible: LOOK.muted,
	colorNeutralStrokeAccessibleHover: LOOK.text,
	colorStrokeFocus1: LOOK.bg,
	colorStrokeFocus2: LOOK.accent,
}
