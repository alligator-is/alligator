/**
 * Bytes in the app (PLANUNG 61, step 5.7): the Rust part passes them as `hex:…` in JSON. Here: read and
 * write them, a size for people, and a preview (text if it is readable UTF-8, else the first bytes).
 */

/** Whether a value is bytes in the app's JSON form. */
export function isBytes(v: unknown): v is string {
	return typeof v === "string" && /^hex:([0-9a-f]{2})*$/i.test(v)
}

export function bytesToHex(b: Uint8Array): string {
	return "hex:" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("")
}

export function hexToBytes(hex: string): Uint8Array {
	const h = hex.replace(/^hex:/, "")
	const out = new Uint8Array(h.length / 2)
	for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16)
	return out
}

/** A size as "512 B", "1.5 KB", "3.2 MB" (1 KB = 1024 bytes). */
export function sizeText(n: number): string {
	if (n < 1024) return `${n} B`
	const units = ["KB", "MB", "GB", "TB"]
	let v = n / 1024
	let u = 0
	while (v >= 1024 && u < units.length - 1) {
		v /= 1024
		u++
	}
	return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`
}

/** Size and a short preview of bytes: as text if readable, else as hex. */
export function bytesPreview(hex: string, max = 120): { size: number, text?: string, hex: string } {
	const b = hexToBytes(hex)
	const head = b.slice(0, max)
	let text: string | undefined
	try {
		const s = new TextDecoder("utf-8", { fatal: true }).decode(b.length > max * 4 ? b.slice(0, max * 4) : b)
		// readable: no control characters except tab and line breaks
		if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)) text = s.length > max ? s.slice(0, max) + "…" : s
	} catch { /* not UTF-8 */ }
	const hexHead = [...head].map((x) => x.toString(16).padStart(2, "0")).join(" ")
	return { size: b.length, text, hex: hexHead + (b.length > max ? " …" : "") }
}

/** The bytes values in a result: the result itself, or the values of a list or map (one level). */
export function bytesIn(v: unknown): { key: string, hex: string }[] {
	if (isBytes(v)) return [{ key: "", hex: v }]
	if (Array.isArray(v)) return v.flatMap((x, i) => isBytes(x) ? [{ key: String(i), hex: x }] : [])
	if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => isBytes(x) ? [{ key: k, hex: x }] : [])
	return []
}

/** Shortens bytes in JSON for display: `hex:` values over `keep` bytes become "<n bytes: …>". */
export function shortenBytes(v: unknown, keep = 32): unknown {
	if (isBytes(v)) {
		const n = (v.length - 4) / 2
		return n > keep ? `hex:${v.slice(4, 4 + keep * 2)}… (${sizeText(n)})` : v
	}
	if (Array.isArray(v)) return v.map((x) => shortenBytes(x, keep))
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shortenBytes(x, keep)]))
	return v
}

/** About how many bytes a value takes on the wire (CBOR: bytes as bytes, a little for each header); at most a few bytes too many. */
export function wireSize(v: unknown): number {
	if (isBytes(v)) return (v.length - 4) / 2 + 5
	if (typeof v === "string") return new TextEncoder().encode(v).length + 5
	if (typeof v === "number" || typeof v === "boolean" || v === null || v === undefined) return 9
	if (Array.isArray(v)) return 5 + v.reduce<number>((n, x) => n + wireSize(x), 0)
	if (typeof v === "object") return 5 + Object.entries(v).reduce<number>((n, [k, x]) => n + wireSize(k) + wireSize(x), 0)
	return 9
}
