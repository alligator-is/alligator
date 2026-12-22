import { createLightTheme, type BrandVariants, type Theme } from "@fluentui/react-components"
import { LOOK } from "./look"

/** Brand ramp in black and grey: Fluent's brand colour (80) is black. */
const RAMP: BrandVariants = {
	10: "#000000", 20: "#000000", 30: "#000000", 40: "#000000", 50: "#000000", 60: "#000000", 70: "#000000", 80: "#000000",
	90: "#1a1a1a", 100: "#333333", 110: "#4d4d4d", 120: "#666666", 130: "#808080", 140: "#a6a6a6", 150: "#d3d3d3", 160: "#f2f2f2",
}

/**
 * Type ramp in rem around the body text (Fluent's 300 = 1rem = 22px, 18px on phones);
 * 200 is the old site's `small`, hero 900 its 57.2px heading.
 */
const TYPE = {
	fontSizeBase100: "0.7rem", lineHeightBase100: "1.45",
	fontSizeBase200: "0.833rem", lineHeightBase200: "1.45",
	fontSizeBase300: "1rem", lineHeightBase300: "1.45",
	fontSizeBase400: "1.1rem", lineHeightBase400: "1.4",
	fontSizeBase500: "1.27rem", lineHeightBase500: "1.35",
	fontSizeBase600: "1.45rem", lineHeightBase600: "1.3",
	fontSizeHero700: "1.8rem", lineHeightHero700: "1.25",
	fontSizeHero800: "2.2rem", lineHeightHero800: "1.2",
	fontSizeHero900: "2.6rem", lineHeightHero900: "1.15",
	fontSizeHero1000: "3.1rem", lineHeightHero1000: "1.1",
}

const SQUARE = {
	borderRadiusNone: "0", borderRadiusSmall: "0", borderRadiusMedium: "0", borderRadiusLarge: "0",
	borderRadiusXLarge: "0", borderRadiusCircular: "0",
}

const base = createLightTheme(RAMP)

/** The Fluent theme of the site: monospace, black and white, no rounded corners. */
export const THEME: Theme = {
	...base,
	...TYPE,
	...SQUARE,
	fontFamilyBase: LOOK.font,
	fontFamilyMonospace: LOOK.font,
	fontFamilyNumeric: LOOK.font,
	fontWeightRegular: 400,
	fontWeightMedium: 400,
	fontWeightSemibold: 700,
	fontWeightBold: 700,
	colorNeutralForeground1: LOOK.black,
	colorNeutralForeground1Hover: LOOK.black,
	colorNeutralForeground1Pressed: LOOK.black,
	colorNeutralForeground2: LOOK.black,
	colorNeutralForeground2Hover: LOOK.black,
	colorNeutralForeground2Pressed: LOOK.black,
	colorNeutralForeground3: LOOK.muted,
	colorNeutralForeground4: LOOK.muted,
	colorNeutralForegroundOnBrand: LOOK.white,
	colorNeutralBackground1: LOOK.white,
	colorNeutralBackground1Hover: LOOK.hover,
	colorNeutralBackground1Pressed: LOOK.hover,
	colorSubtleBackgroundHover: LOOK.hover,
	colorSubtleBackgroundPressed: LOOK.hover,
	colorBrandBackground: LOOK.black,
	colorBrandBackgroundHover: LOOK.hover,
	colorBrandBackgroundPressed: LOOK.hover,
	colorBrandForeground1: LOOK.black,
	colorBrandForeground2: LOOK.black,
	colorBrandForegroundLink: LOOK.black,
	colorBrandForegroundLinkHover: LOOK.black,
	colorBrandForegroundLinkPressed: LOOK.black,
	colorBrandStroke1: LOOK.black,
	colorCompoundBrandStroke: LOOK.black,
	colorCompoundBrandStrokeHover: LOOK.black,
	colorCompoundBrandStrokePressed: LOOK.black,
	colorNeutralStroke1: LOOK.black,
	colorNeutralStroke1Hover: LOOK.black,
	colorNeutralStroke1Pressed: LOOK.black,
	colorNeutralStrokeAccessible: LOOK.black,
	colorNeutralStrokeAccessibleHover: LOOK.black,
	colorStrokeFocus1: LOOK.white,
	colorStrokeFocus2: LOOK.black,
	shadow4: LOOK.shadow,
	shadow8: LOOK.shadow,
}
