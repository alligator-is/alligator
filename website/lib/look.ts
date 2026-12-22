/**
 * The look of alligator.is, measured on the site of 2019: Source Code Pro, black on white,
 * 22px text, light 57.2px headings, black blocks with white bold text, square corners,
 * greenyellow on hover and focus.
 */
export const LOOK = {
	font: '"Source Code Pro", ui-monospace, Menlo, Consolas, monospace',
	black: "#000000",
	white: "#ffffff",
	/** Hover and focus of black blocks (old site: `#adff2f`). */
	hover: "#adff2f",
	/** Even table rows (old site: `lightgray`). */
	stripe: "#d3d3d3",
	/** Secondary text on white, 12.6:1. */
	muted: "#333333",
	/** Shadow of the card (old site `.Login`). */
	shadow: "0 1px 3px 2px rgba(0, 0, 0, 0.57)",
} as const
