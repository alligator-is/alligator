/**
 * What a node manages, next to the same calls over HTTPS: the measurements of the guide `performance`,
 * taken with `interop/load.ts` on one computer (PLANUNG HL.2). The words of each chart are in
 * `lib/i18n` (`examples.items.performance.charts`), in the same order.
 */

/** What is measured side by side, in the order of the values. */
export const PROTOCOLS = ["Alligator", "HTTP/1.1", "HTTP/2"] as const

/** The systems of the measurements, each a panel of its own. */
export const SYSTEMS = { windows: "Windows 11", linux: "Linux" } as const
export type System = keyof typeof SYSTEMS

/** A value, or two times: for half of the answers and for 99 of 100. */
export type Value = number | [half: number, most: number]

/** The values of one language, in the order of `PROTOCOLS`; Rust has no HTTPS without further packages. */
export type Row = [language: string, ...values: Value[]]

export type Chart = Record<System, Row[]>

export const MEASUREMENTS: Chart[] = [
	{
		windows: [
			["TypeScript", 7670, 7440, 6040],
			["Go", 15600, 13000, 9350],
			["Rust", 12500],
		],
		linux: [
			["TypeScript", 8000, 6800, 5520],
			["Go", 9130, 7860, 6190],
			["Rust", 9810],
		],
	},
	{
		windows: [
			["TypeScript", 43400, 14500, 31500],
			["Go", 143000, 92500, 16900],
			["Rust", 126000],
		],
		linux: [
			["TypeScript", 42100, 14100, 28800],
			["Go", 93200, 113000, 30800],
			["Rust", 132000],
		],
	},
	{
		windows: [
			["TypeScript", [1.39, 2.99], [4.06, 9.77], [1.8, 5.13]],
			["Go", [0.38, 1.21], [0.53, 3.34], [3.61, 6.01]],
			["Rust", [0.49, 0.92]],
		],
		linux: [
			["TypeScript", [1.48, 2.25], [4.1, 11.54], [1.96, 6.4]],
			["Go", [0.64, 1.46], [0.34, 2.66], [2.07, 3.48]],
			["Rust", [0.48, 0.86]],
		],
	},
	{
		windows: [
			["TypeScript", 110, 479, 392],
			["Go", 362, 671, 630],
			["Rust", 576],
		],
		linux: [
			["TypeScript", 64.0, 758, 422],
			["Go", 564, 2380, 1050],
			["Rust", 676],
		],
	},
	{
		windows: [
			["TypeScript", 14.17, 2.23, 2.23],
			["Go", 2.99, 1.31, 1.4],
			["Rust", 3.09],
		],
		linux: [
			["TypeScript", 18.81, 1.93, 1.92],
			["Go", 2.54, 1.02, 1.11],
			["Rust", 1.75],
		],
	},
]

/** A value as the language writes numbers, with its unit; the space before it does not break. */
export function valueText(value: Value, unit: string, lang: string): string {
	const numbers = [value].flat().map((n) => n.toLocaleString(lang, { minimumFractionDigits: Number.isInteger(n) ? 0 : 2 }))
	return numbers.join(" / ") + unit.replace(" ", " ")
}

/** How long the bar of a value is, in percent of the longest one of its panel. */
export function barOf(value: Value, rows: Row[]): { solid: number; whole: number } {
	const all = rows.flatMap(([, ...values]) => values.flat())
	const percent = (n: number) => Math.round((1000 * n) / Math.max(...all)) / 10
	const [solid, whole] = [value].flat()
	return { solid: percent(solid!), whole: percent(whole ?? solid!) }
}
