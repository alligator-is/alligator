/**
 * The measurements in the guides, taken on one computer. The words of each chart are in `lib/i18n`
 * (`examples.items.<slug>.charts`), in the same order.
 */

/** A value, or two times: for half of the answers and for 99 of 100. */
export type Value = number | [half: number, most: number]

/** The values of one language, in the order of `columns`. */
export type Row = [language: string, ...values: Value[]]

/** The rows of each panel, by its ID. */
export type Chart = Record<string, Row[]>

/** `columns`: what is measured side by side; `panels`: the names by ID, one of them shows at a time. */
export type Measurements = { columns: string[]; panels: Record<string, string>; charts: Chart[] }

/**
 * Two nodes in Go and Rust with 20 ms there and back, when so many percent of the packets are lost each way:
 * `node interop/load-docker.ts net` (PLANUNG QU4.7).
 */
export const OVER_QUIC: Measurements = {
	columns: ["TCP", "QUIC"],
	panels: { "loss-0": "0 %", "loss-1": "1 %", "loss-5": "5 %" },
	charts: [
		{
			"loss-0": [
				["Rust", [21, 22], [21, 22]],
				["Go", [21, 22], [21, 23]],
			],
			"loss-1": [
				["Rust", [21, 248], [21, 90]],
				["Go", [21, 246], [21, 69]],
			],
			"loss-5": [
				["Rust", [21, 293], [21, 184]],
				["Go", [21, 352], [21, 70]],
			],
		},
		{
			"loss-0": [
				["Rust", [21, 21], [21, 22]],
				["Go", [21, 21], [21, 22]],
			],
			"loss-1": [
				["Rust", [21, 50], [21, 46]],
				["Go", [21, 52], [21, 45]],
			],
			"loss-5": [
				["Rust", [31, 277], [21, 49]],
				["Go", [31, 96], [21, 50]],
			],
		},
		{
			"loss-0": [
				["Rust", [21, 23], [20, 23]],
				["Go", [21, 23], [20, 22]],
			],
			"loss-1": [
				["Rust", [21, 62], [20, 41]],
				["Go", [22, 61], [22, 45]],
			],
			"loss-5": [
				["Rust", [22, 82], [21, 46]],
				["Go", [41, 280], [41, 96]],
			],
		},
		{
			"loss-0": [
				["Rust", 42.98, 35.85],
				["Go", 42.64, 38.16],
			],
			"loss-1": [
				["Rust", 0.9, 14.65],
				["Go", 0.75, 1.09],
			],
			"loss-5": [
				["Rust", 0.26, 4.66],
				["Go", 0.28, 0.46],
			],
		},
		{
			"loss-0": [
				["Rust", 64, 65],
				["Go", 65, 66],
			],
			"loss-1": [
				["Rust", 63, 65],
				["Go", 66, 68],
			],
			"loss-5": [
				["Rust", 66, 91],
				["Go", 78, 73],
			],
		},
		{
			"loss-0": [
				["Rust", 148, 154],
				["Go", 150, 155],
			],
			"loss-1": [
				["Rust", 150, 156],
				["Go", 153, 159],
			],
			"loss-5": [
				["Rust", 203, 196],
				["Go", 202, 202],
			],
		},
	],
}

/**
 * What a node manages, next to the same calls over HTTPS: `node interop/load.ts` (PLANUNG HL.2). Rust has
 * no HTTPS without further packages.
 */
export const NEXT_TO_HTTPS: Measurements = {
	columns: ["Alligator", "HTTP/1.1", "HTTP/2"],
	panels: { windows: "Windows 11", linux: "Linux" },
	charts: [
		{
			windows: [
				["Rust", 12500],
				["Go", 15600, 13000, 9350],
				["TypeScript", 7670, 7440, 6040],
			],
			linux: [
				["Rust", 9810],
				["Go", 9130, 7860, 6190],
				["TypeScript", 8000, 6800, 5520],
			],
		},
		{
			windows: [
				["Rust", 126000],
				["Go", 143000, 92500, 16900],
				["TypeScript", 43400, 14500, 31500],
			],
			linux: [
				["Rust", 132000],
				["Go", 93200, 113000, 30800],
				["TypeScript", 42100, 14100, 28800],
			],
		},
		{
			windows: [
				["Rust", [0.49, 0.92]],
				["Go", [0.38, 1.21], [0.53, 3.34], [3.61, 6.01]],
				["TypeScript", [1.39, 2.99], [4.06, 9.77], [1.8, 5.13]],
			],
			linux: [
				["Rust", [0.48, 0.86]],
				["Go", [0.64, 1.46], [0.34, 2.66], [2.07, 3.48]],
				["TypeScript", [1.48, 2.25], [4.1, 11.54], [1.96, 6.4]],
			],
		},
		{
			windows: [
				["Rust", 576],
				["Go", 362, 671, 630],
				["TypeScript", 110, 479, 392],
			],
			linux: [
				["Rust", 676],
				["Go", 564, 2380, 1050],
				["TypeScript", 64.0, 758, 422],
			],
		},
		{
			windows: [
				["Rust", 3.09],
				["Go", 2.99, 1.31, 1.4],
				["TypeScript", 14.17, 2.23, 2.23],
			],
			linux: [
				["Rust", 1.75],
				["Go", 2.54, 1.02, 1.11],
				["TypeScript", 18.81, 1.93, 1.92],
			],
		},
	],
}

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
