/**
 * Load of a node for the app (SPEC 13.5, PLANUNG 64 K5): how much of CPU, GPU, RAM, bandwidth
 * and open calls is in use, from what the node reports with `node.load.*`. The values are only
 * shown, never kept (no history, SPEC 14.2).
 */

/** `load` as the app's Rust part passes it (free values; `null` = not measured). */
export type LoadInfo = {
	cpu: number | null, ram: number | null, net: number | null, gpu: number | null, vram: number | null, open: number, max: number,
}
/** The equipment in rough numbers (`hw`, rounded by the node). */
export type HwInfo = {
	cores: number | null, score: number | null, ram: number | null, gpus: number, vram: number | null, up: number | null,
}
/** What can be busy; `vram` is the memory of the GPUs; `open` are the open calls against `max`. */
export type Part = "cpu" | "gpu" | "vram" | "ram" | "net" | "open"
export const PARTS: Part[] = ["cpu", "gpu", "vram", "ram", "net", "open"]
/** Free (green), medium (yellow) or busy (red). */
export type Level = "free" | "medium" | "busy"

export type Usage = {
	/** Used share 0…1 per part; parts without a value are missing. */
	used: Partial<Record<Part, number>>
	/** The bottleneck among the parts that count, `undefined` without any value. */
	worst?: Part
	level?: Level
}

// in percent steps: the values are rounded anyway (10 % steps, 64 MB)
const share = (free: number, total: number) => Math.min(1, Math.max(0, Math.round((1 - free / total) * 100) / 100))

/** Used share per part: CPU and GPU from the free percent, VRAM, RAM and bandwidth against `hw`, calls against `max`. */
export function usedParts(load: LoadInfo, hw?: HwInfo | null): Partial<Record<Part, number>> {
	const used: Partial<Record<Part, number>> = {}
	if (load.cpu !== null) used.cpu = share(load.cpu, 100)
	if (load.gpu !== null) used.gpu = share(load.gpu, 100)
	if (load.vram !== null && hw?.vram) used.vram = share(load.vram, hw.vram)
	if (load.ram !== null && hw?.ram) used.ram = share(load.ram, hw.ram)
	if (load.net !== null && hw?.up) used.net = share(load.net, hw.up)
	if (load.max > 0) used.open = Math.min(1, load.open / load.max)
	return used
}

/** The level of a share: below 50 % free, below 80 % medium, else busy. */
export function levelOf(used: number): Level {
	return used < 0.5 ? "free" : used < 0.8 ? "medium" : "busy"
}

/**
 * How busy a node is: the bottleneck among `important` (SPEC 13.5: `cpu`, `gpu`, `ram`, `net`)
 * plus the open calls; without `important` all parts count.
 */
export function usageOf(load: LoadInfo, hw?: HwInfo | null, important?: string[]): Usage {
	const used = usedParts(load, hw)
	// the memory of the GPU counts where the GPU does
	const counts = (p: Part) => p === "open" || !important?.length || important.includes(p) || (p === "vram" && important.includes("gpu"))
	let worst: Part | undefined
	for (const p of PARTS) if (used[p] !== undefined && counts(p) && (worst === undefined || used[p]! > used[worst]!)) worst = p
	return worst === undefined ? { used } : { used, worst, level: levelOf(used[worst]!) }
}

/** The free value of a part as short text (`40 %`, `3.2 GB`, `1.5 MB/s`, `2/64`). */
export function freeText(part: Part, load: LoadInfo): string {
	switch (part) {
		case "cpu": return load.cpu === null ? "–" : `${load.cpu} %`
		case "gpu": return load.gpu === null ? "–" : `${load.gpu} %`
		case "vram": return load.vram === null ? "–" : load.vram >= 1024 ? `${(load.vram / 1024).toFixed(1)} GB` : `${load.vram} MB`
		case "ram": return load.ram === null ? "–" : load.ram >= 1024 ? `${(load.ram / 1024).toFixed(1)} GB` : `${load.ram} MB`
		case "net": return load.net === null ? "–" : load.net >= 1024 ? `${(load.net / 1024).toFixed(1)} MB/s` : `${load.net} KB/s`
		case "open": return `${load.open}/${load.max}`
	}
}

/** `load` from a `node.load.get` answer (`{cpu?, ram?, …, hw?}`, SPEC 13.5); `undefined` if it is none. */
export function loadFromAnswer(v: unknown): { load: LoadInfo, hw: HwInfo | null } | undefined {
	if (typeof v !== "object" || v === null) return undefined
	const o = v as Record<string, unknown>
	const n = (x: unknown) => typeof x === "number" ? x : null
	if (typeof o.open !== "number" || typeof o.max !== "number") return undefined
	const load: LoadInfo = { cpu: n(o.cpu), ram: n(o.ram), net: n(o.net), gpu: n(o.gpu), vram: n(o.vram), open: o.open, max: o.max }
	const h = o.hw as Record<string, unknown> | undefined
	if (typeof h !== "object" || h === null) return { load, hw: null }
	const cpu = h.cpu as Record<string, unknown> | undefined
	const gpu = Array.isArray(h.gpu) ? h.gpu as Array<Record<string, unknown>> : []
	const net = h.net as Record<string, unknown> | undefined
	return {
		load,
		hw: {
			cores: n(cpu?.cores), score: n(cpu?.score), ram: n(h.ram), gpus: gpu.length,
			vram: gpu.length ? gpu.reduce((s, g) => s + (n(g.vram) ?? 0), 0) : null, up: n(net?.up),
		},
	}
}

/**
 * The `needs` for the ranking and the call: the own JSON (if any) with `important` from the toggles
 * on top; `undefined` without either, `null` if the JSON is not an object.
 */
export function needsText(custom: string, important: string[], mustGroups = "", shouldGroups = ""): string | undefined | null {
	let base: Record<string, unknown> = {}
	if (custom.trim()) {
		try {
			const v: unknown = JSON.parse(custom)
			if (typeof v !== "object" || v === null || Array.isArray(v)) return null
			base = v as Record<string, unknown>
		} catch {
			return null
		}
	}
	if (important.length) base = { ...base, important }
	for (const [key, text] of [["must", mustGroups], ["should", shouldGroups]] as const) {
		const groups = groupLists(text)
		if (groups === null) return null
		if (groups.length === 0) continue
		const req = typeof base[key] === "object" && base[key] !== null ? base[key] as Record<string, unknown> : {}
		base = { ...base, [key]: { ...req, groups } }
	}
	return Object.keys(base).length ? JSON.stringify(base) : undefined
}

/** A group name (PLANUNG GZ7): letters, digits and `_ . : / -`, 1–128 characters. */
const GROUP_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/

/**
 * Groups as typed in a field (4e.6): comma = one of them, semicolon = and, e.g.
 * `zone:ch, zone:eu; org:klinik-nord` → `[["zone:ch", "zone:eu"], ["org:klinik-nord"]]`.
 * Empty → `[]`; a name against GZ7 or more than 8 lists or 16 names → `null`.
 */
export function groupLists(text: string): string[][] | null {
	const lists = text.split(";").map((l) => l.split(",").map((x) => x.trim()).filter((x) => x)).filter((l) => l.length)
	if (lists.length > 8 || lists.flat().length > 16) return null
	return lists.every((l) => l.every((x) => GROUP_NAME.test(x))) ? lists : null
}

/** The zones among groups (`zone:ch` → `ch`), e.g. from `admin.status.groups` or a candidate. */
export function zonesOf(groups: unknown): string[] {
	return Array.isArray(groups) ? groups.filter((g): g is string => typeof g === "string" && g.startsWith("zone:")).map((g) => g.slice(5)) : []
}
