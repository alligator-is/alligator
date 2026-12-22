/**
 * The look of the site: dark green like the app icon, light text, lime as the one accent.
 * The same values are CSS variables in `styles/base.css`; keep both in step.
 */
export const LOOK = {
	font: '"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, Roboto, "Helvetica Neue", Arial, sans-serif',
	mono: '"Source Code Pro", ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace',
	/** Page background. */
	bg: "#0d1812",
	/** Cards, code, inputs. */
	raised: "#13221a",
	/** Hover of raised surfaces. */
	raisedHover: "#192c21",
	border: "#24392d",
	borderStrong: "#35523f",
	text: "#e4eee6",
	strong: "#f3f8f4",
	/** Secondary text, 8:1 on the page. */
	muted: "#9fb5a6",
	/** Links, buttons, focus; 11:1 on the page. */
	accent: "#a3e05a",
	accentHover: "#bcec80",
	/** Text on the accent. */
	onAccent: "#10230c",
} as const
