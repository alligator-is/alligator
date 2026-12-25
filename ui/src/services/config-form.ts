/**
 * The settings of a node as a form (PLANUNG RF24): which limits belong together, their range from the
 * schema of `node.json` (SPEC 11.4), the values a slider stops at, and what was changed. Pure, for the
 * panel and tests; the texts are `config.limit.<name>` and `config.group.<key>`.
 */
import { sizeText } from "./bytes.ts"

/** What a number means: `never`/`none`/`atOnce` say what 0 stands for. */
export type LimitUnit = { unit: "count" | "s" | "ms" | "bytes" | "days", zero?: "never" | "none" | "atOnce" }
export type LimitRange = { min: number, max: number, default: number }
export type LimitGroup = { key: string, more: boolean, limits: Record<string, LimitUnit> }

const count: LimitUnit = { unit: "count" }

/** `more`: only shown on request. */
export const LIMIT_GROUPS: LimitGroup[] = [
	{ key: "connections", more: false, limits: { connections: count, connectionsPerPeer: count, connectionsPerIp: count, idleTimeoutS: { unit: "s", zero: "never" } } },
	{ key: "calls", more: false, limits: { inboundCalls: count, handlerTimeoutS: { unit: "s", zero: "never" }, bufferedBytes: { unit: "bytes" }, closeWaitS: { unit: "s" } } },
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

/** The retention periods of the audit log (`log` in `node.json`, SPEC 13.3, PLANUNG LF1). */
export const LOG_PERIODS: Record<"keepDays" | "ipDays", LimitUnit> = { keepDays: { unit: "days" }, ipDays: { unit: "days", zero: "atOnce" } }
/** Keeping the entries longer than this needs a reason (PLANUNG LF7). */
export const LOG_REASON_DAYS = 30

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The ranges of all limits from the JSON Schema of `node.json`, or of the numbers in another object like `log`. */
export function limitRanges(schema: unknown, key = "limits"): Record<string, LimitRange> {
	const of = isMap(schema) && isMap(schema.properties) ? schema.properties[key] : undefined
	const props = isMap(of) ? of.properties : undefined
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
const DAYS = [0, 1, 2, 3, 4, 5, 7, 10, 14, 21, 30, 45, 60, 90, 120, 180, 270, 365, 545, 730]

/**
 * The values a slider stops at, ascending: every number in a small range, else round ones closer
 * together at the small end. The ends, the default and `keep` (the value now) are always there.
 */
export function limitStops(range: LimitRange, unit: LimitUnit["unit"], ...keep: number[]): number[] {
	const { min, max } = range
	if (max - min <= 100 && unit !== "days") return Array.from({ length: max - min + 1 }, (_, i) => min + i)
	const round: number[] = []
	if (unit === "s") round.push(...TIMES)
	else if (unit === "days") round.push(...DAYS)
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
export function limitText(value: number, u: LimitUnit, t: (key: string, params?: Record<string, string | number>) => string, lang: string): string {
	if (value === 0 && u.zero) return t(`config.${u.zero}`)
	if (u.unit === "bytes") return sizeText(value).replace(".0 ", " ")
	if (u.unit === "days") return t(value === 1 ? "config.day" : "config.days", { n: value })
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

/** The targets of port forwarding (`forward` in `node.json`, SPEC 12.6), by name; none with an older node. */
export function forwardTargets(config: Record<string, unknown>): [name: string, target: string][] {
	return Object.entries(isMap(config.forward) ? config.forward : {})
		.flatMap(([name, target]): [string, string][] => typeof target === "string" ? [[name, target]] : [])
		.sort(([a], [b]) => a < b ? -1 : 1)
}

/** Puts `b` over `a`, maps inside merged. */
function merge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
	const out = { ...a }
	for (const [k, v] of Object.entries(b)) out[k] = isMap(v) && isMap(out[k]) ? merge(out[k], v) : v
	return out
}

/** Maps of which only the changed values are sent. */
const PARTS = ["limits", "log"]

/** Only what differs from the settings now; maps like `limits` with their changed values only. */
function differing(now: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(next).flatMap(([k, v]) => {
		const old = now[k]
		if (PARTS.includes(k) && isMap(v) && isMap(old)) {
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
	Object.entries(changes).reduce((n, [k, v]) => n + (PARTS.includes(k) && isMap(v) ? Object.keys(v).length : 1), 0)

/** `log` of the node; `access` (PLANUNG LF10) is missing with an older one. */
export type LogPeriods = { keepDays: number, ipDays: number, access?: boolean }

/**
 * The texts below the sliders of the log for the periods `next` instead of `now` (PLANUNG LF7):
 * a reason for long ones, what the next start deletes or truncates, and that longer ones bring nothing back.
 */
export function logHints(now: LogPeriods, next: LogPeriods): string[] {
	const out: string[] = []
	if (next.keepDays > LOG_REASON_DAYS) out.push("config.log.reason")
	if (next.keepDays < now.keepDays) out.push("config.log.shorter")
	if (next.ipDays < now.ipDays) out.push("config.log.shorterIp")
	if (next.keepDays > now.keepDays || next.ipDays > now.ipDays) out.push("config.log.longer")
	return out
}
