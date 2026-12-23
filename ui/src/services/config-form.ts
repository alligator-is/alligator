/**
 * The settings of a node as a form (PLANUNG RF24): which limits belong together, their range from the
 * schema of `node.json` (SPEC 11.4), the values a slider stops at, and what was changed. Pure, for the
 * panel and tests; the texts are `config.limit.<name>` and `config.group.<key>`.
 */
import { sizeText } from "./bytes.ts"

/** What a number means: `never`/`none` say what 0 stands for. */
export type LimitUnit = { unit: "count" | "s" | "ms" | "bytes", zero?: "never" | "none" }
export type LimitRange = { min: number, max: number, default: number }
export type LimitGroup = { key: string, more: boolean, limits: Record<string, LimitUnit> }

const count: LimitUnit = { unit: "count" }

/** `more`: only shown on request. */
export const LIMIT_GROUPS: LimitGroup[] = [
	{ key: "connections", more: false, limits: { connections: count, connectionsPerPeer: count, connectionsPerIp: count, idleTimeoutS: { unit: "s", zero: "never" } } },
	{ key: "calls", more: false, limits: { inboundCalls: count, handlerTimeoutS: { unit: "s", zero: "never" }, bufferedBytes: { unit: "bytes" } } },
	{
		key: "overload", more: true,
		limits: { handshakes: count, handshakeRate: count, admissionS: { unit: "s" }, dials: count, dialsPerIp: count, keyFetchesPerIp: count, holds: { unit: "count", zero: "none" } },
	},
	{
		key: "tokens", more: true,
		limits: { tokensPerPeer: count, tokenSize: { unit: "bytes" }, tokenBlocks: count, datalogFacts: count, datalogIterations: count, datalogTimeMs: { unit: "ms" } },
	},
	{ key: "dht", more: true, limits: { dhtRequestsPerIp: count, dhtStoresPerIp: count, dhtEntries: { unit: "count", zero: "none" } } },
]

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The ranges of all limits from the JSON Schema of `node.json`. */
export function limitRanges(schema: unknown): Record<string, LimitRange> {
	const props = isMap(schema) && isMap(schema.properties) && isMap(schema.properties.limits) ? schema.properties.limits.properties : undefined
	if (!isMap(props)) return {}
	return Object.fromEntries(Object.entries(props).flatMap(([name, v]) =>
		isMap(v) && typeof v.minimum === "number" && typeof v.maximum === "number" && typeof v.default === "number"
			? [[name, { min: v.minimum, max: v.maximum, default: v.default }]] : []))
}

/** The groups for the limits this node has; those the app has no name for come last, in `other`. */
export function limitGroups(limits: Record<string, unknown>, ranges: Record<string, LimitRange>): LimitGroup[] {
	const here = (name: string) => typeof limits[name] === "number" && ranges[name] !== undefined
	const known = new Set(LIMIT_GROUPS.flatMap((g) => Object.keys(g.limits)))
	const other = Object.keys(limits).filter((n) => !known.has(n))
	return [...LIMIT_GROUPS, { key: "other", more: true, limits: Object.fromEntries(other.map((n) => [n, count])) }]
		.map((g) => ({ ...g, limits: Object.fromEntries(Object.entries(g.limits).filter(([n]) => here(n))) }))
		.filter((g) => Object.keys(g.limits).length > 0)
}

const TIMES = [0, 1, 2, 3, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300, 600, 900, 1200, 1800, 3600, 7200, 14_400, 28_800, 43_200, 86_400]
const STEPS = [1, 1.5, 2, 3, 4, 5, 6, 8]

/**
 * The values a slider stops at, ascending: every number in a small range, else round ones closer
 * together at the small end. The ends, the default and `keep` (the value now) are always there.
 */
export function limitStops(range: LimitRange, unit: LimitUnit["unit"], ...keep: number[]): number[] {
	const { min, max } = range
	if (max - min <= 100) return Array.from({ length: max - min + 1 }, (_, i) => min + i)
	const round: number[] = []
	if (unit === "s") round.push(...TIMES)
	else if (unit === "bytes") for (let v = 256; v <= max; v *= 2) round.push(v, v * 1.5)
	else for (let ten = 1; ten <= max; ten *= 10) round.push(...STEPS.map((s) => s * ten))
	const fixed = [min, max, range.default, ...keep].filter((v) => v >= min && v <= max)
	// no round value right beside a fixed one (1000 beside 1024)
	const near = (v: number) => fixed.some((f) => f !== v && Math.abs(f - v) < f * 0.05)
	const all = [...fixed, ...round.filter((v) => Number.isInteger(v) && v >= min && v <= max && !near(v))]
	return [...new Set(all)].sort((a, b) => a - b)
}

/** Position of the stop closest to `value`. */
export function stopOf(stops: number[], value: number): number {
	let best = 0
	stops.forEach((s, i) => { if (Math.abs(s - value) < Math.abs(stops[best]! - value)) best = i })
	return best
}

/** A limit to read: `5 min`, `8 MB`, `1’024` (in the language of the app), and what 0 stands for. */
export function limitText(value: number, u: LimitUnit, t: (key: string) => string, lang: string): string {
	if (value === 0 && u.zero) return t(`config.${u.zero}`)
	if (u.unit === "bytes") return sizeText(value).replace(".0 ", " ")
	if (u.unit === "ms") return `${value} ms`
	if (u.unit === "count") return value.toLocaleString(lang)
	const parts = [[Math.floor(value / 3600), "h"], [Math.floor(value / 60) % 60, "min"], [value % 60, "s"]] as const
	return parts.filter(([n]) => n > 0).map(([n, name]) => `${n} ${name}`).join(" ") || "0 s"
}

/** What was typed for a limit: a whole number in its range, else undefined. */
export function limitValue(text: string, range: LimitRange): number | undefined {
	const s = text.trim()
	const n = Number(s)
	return /^\d+$/.test(s) && n >= range.min && n <= range.max ? n : undefined
}

/** Puts `b` over `a`, maps inside merged. */
function merge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
	const out = { ...a }
	for (const [k, v] of Object.entries(b)) out[k] = isMap(v) && isMap(out[k]) ? merge(out[k], v) : v
	return out
}

/** Only what differs from the settings now; maps like `limits` with their changed values only. */
function differing(now: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(next).flatMap(([k, v]) => {
		const old = now[k]
		if (k === "limits" && isMap(v) && isMap(old)) {
			const d = differing(old, v)
			return Object.keys(d).length ? [[k, d]] : []
		}
		return JSON.stringify(old) === JSON.stringify(v) ? [] : [[k, v]]
	}))
}

/** What `admin.config.set` gets from the form and the text lines (which win). */
export function configChanges(now: Record<string, unknown>, form: Record<string, unknown>, lines: Record<string, unknown>): Record<string, unknown> {
	return differing(now, merge(form, lines))
}

/** Number of changed values. */
export const changeCount = (changes: Record<string, unknown>): number =>
	Object.entries(changes).reduce((n, [k, v]) => n + (k === "limits" && isMap(v) ? Object.keys(v).length : 1), 0)
