/**
 * QR-Code nach ISO/IEC 18004, ohne Bibliothek (Schritt 4.4): Modus alphanumerisch oder Byte,
 * Versionen 1 bis 40, Fehlerkorrektur L, M, Q, H, Maske nach den vier Strafregeln.
 * Tickets passen in Großbuchstaben in den Alphanumerik-Modus (base32 nutzt nur A–Z, 2–7).
 */

export type Ecc = "L" | "M" | "Q" | "H";
export type Qr = { version: number; ecc: Ecc; mask: number; size: number; modules: boolean[][] };

const ECC_ROW: Record<Ecc, number> = { L: 0, M: 1, Q: 2, H: 3 };
/** Bits der Fehlerkorrektur im Formatfeld. */
const ECC_FORMAT: Record<Ecc, number> = { L: 1, M: 0, Q: 3, H: 2 };

/** Fehlerkorrektur-Codewörter pro Block, [Stufe][Version]. */
const EC_PER_BLOCK = [
	[-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
	[-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
	[-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
	[-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];
/** Anzahl Blöcke, [Stufe][Version]. */
const BLOCKS = [
	[-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
	[-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
	[-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
	[-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

export const ALPHANUMERIC = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

/** Module für Daten und Fehlerkorrektur (ohne Funktionsmuster, Format, Version). */
export function rawDataModules(ver: number): number {
	let r = (16 * ver + 128) * ver + 64;
	if (ver >= 2) {
		const n = Math.floor(ver / 7) + 2;
		r -= (25 * n - 10) * n - 55;
		if (ver >= 7) r -= 36;
	}
	return r;
}

/** Datencodewörter einer Version und Stufe. */
export function dataCodewords(ver: number, ecc: Ecc): number {
	const e = ECC_ROW[ecc];
	return Math.floor(rawDataModules(ver) / 8) - EC_PER_BLOCK[e]![ver]! * BLOCKS[e]![ver]!;
}

/** Mittelpunkte der Ausrichtungsmuster (Zeilen und Spalten) einer Version. */
export function alignmentPositions(ver: number): number[] {
	if (ver === 1) return [];
	const n = Math.floor(ver / 7) + 2;
	const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
	const out = [6];
	for (let pos = ver * 4 + 17 - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
	return out;
}

// GF(256) mit x^8 + x^4 + x^3 + x^2 + 1
function gfMul(a: number, b: number): number {
	let r = 0;
	for (let i = 7; i >= 0; i--) {
		r = (r << 1) ^ ((r >>> 7) * 0x11d);
		r ^= ((b >>> i) & 1) * a;
	}
	return r & 0xff;
}

/** Rest der Division durch das Generatorpolynom vom Grad `degree` (Fehlerkorrektur eines Blocks). */
export function reedSolomon(data: number[], degree: number): number[] {
	// Generator (x − α^0)…(x − α^(degree−1)), höchster Koeffizient (1) weggelassen
	const gen = new Array<number>(degree).fill(0);
	gen[degree - 1] = 1;
	let root = 1;
	for (let i = 0; i < degree; i++) {
		for (let j = 0; j < degree; j++) {
			gen[j] = gfMul(gen[j]!, root);
			if (j + 1 < degree) gen[j] = gen[j]! ^ gen[j + 1]!;
		}
		root = gfMul(root, 2);
	}
	const rem = new Array<number>(degree).fill(0);
	for (const b of data) {
		const f = b ^ rem.shift()!;
		rem.push(0);
		for (let j = 0; j < degree; j++) rem[j] = rem[j]! ^ gfMul(gen[j]!, f);
	}
	return rem;
}

const charCountBits = (alnum: boolean, ver: number) => (alnum ? (ver < 10 ? 9 : ver < 27 ? 11 : 13) : ver < 10 ? 8 : 16);

/** Version und Datencodewörter (mit Modus, Länge, Abschluss und Füllbytes) für einen Text. */
export function qrData(text: string, ecc: Ecc): { version: number; data: number[] } {
	const alnum = [...text].every((c) => ALPHANUMERIC.includes(c));
	const bytes = alnum ? [] : [...new TextEncoder().encode(text)];
	const count = alnum ? text.length : bytes.length;
	const dataBits = alnum ? 11 * Math.floor(count / 2) + 6 * (count % 2) : 8 * count;
	let version = 0;
	for (let v = 1; v <= 40; v++) {
		if (4 + charCountBits(alnum, v) + dataBits <= dataCodewords(v, ecc) * 8) {
			version = v;
			break;
		}
	}
	if (!version) throw new Error(`zu lang für einen QR-Code (${count} Zeichen)`);
	const bits: number[] = [];
	const put = (value: number, n: number) => {
		for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1);
	};
	put(alnum ? 0b0010 : 0b0100, 4);
	put(count, charCountBits(alnum, version));
	if (alnum) {
		for (let i = 0; i + 1 < text.length; i += 2) put(ALPHANUMERIC.indexOf(text[i]!) * 45 + ALPHANUMERIC.indexOf(text[i + 1]!), 11);
		if (text.length % 2) put(ALPHANUMERIC.indexOf(text[text.length - 1]!), 6);
	} else for (const b of bytes) put(b, 8);
	const cap = dataCodewords(version, ecc) * 8;
	put(0, Math.min(4, cap - bits.length));
	put(0, (8 - (bits.length % 8)) % 8);
	const data: number[] = [];
	for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
	for (let pad = 0xec; data.length < cap / 8; pad ^= 0xec ^ 0x11) data.push(pad);
	return { version, data };
}

/** Datencodewörter in Blöcke teilen, Fehlerkorrektur anhängen und verschränken. */
export function interleave(data: number[], version: number, ecc: Ecc): number[] {
	const e = ECC_ROW[ecc];
	const n = BLOCKS[e]![version]!;
	const ecLen = EC_PER_BLOCK[e]![version]!;
	const raw = Math.floor(rawDataModules(version) / 8);
	const short = n - (raw % n);
	const shortLen = Math.floor(raw / n) - ecLen;
	const blocks: { d: number[]; ec: number[] }[] = [];
	for (let i = 0, k = 0; i < n; i++) {
		const d = data.slice(k, k + shortLen + (i < short ? 0 : 1));
		k += d.length;
		blocks.push({ d, ec: reedSolomon(d, ecLen) });
	}
	const out: number[] = [];
	for (let i = 0; i <= shortLen; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]!);
	for (let i = 0; i < ecLen; i++) for (const b of blocks) out.push(b.ec[i]!);
	return out;
}

/** 15 Formatbits (Stufe, Maske, BCH, XOR 0x5412). */
export function formatBits(ecc: Ecc, mask: number): number {
	const d = (ECC_FORMAT[ecc] << 3) | mask;
	let r = d;
	for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
	return ((d << 10) | r) ^ 0x5412;
}

/** 18 Versionsbits (ab Version 7). */
export function versionBits(ver: number): number {
	let r = ver;
	for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1f25);
	return (ver << 12) | r;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
	(x, y) => (x + y) % 2 === 0,
	(_x, y) => y % 2 === 0,
	(x) => x % 3 === 0,
	(x, y) => (x + y) % 3 === 0,
	(x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
	(x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
	(x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
	(x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

type Grid = { size: number; m: boolean[][]; fn: boolean[][] };

function setFn(g: Grid, x: number, y: number, dark: boolean): void {
	g.m[y]![x] = dark;
	g.fn[y]![x] = true;
}

function drawFormat(g: Grid, ecc: Ecc, mask: number): void {
	const bits = formatBits(ecc, mask);
	const bit = (i: number) => ((bits >>> i) & 1) === 1;
	for (let i = 0; i <= 5; i++) setFn(g, 8, i, bit(i));
	setFn(g, 8, 7, bit(6));
	setFn(g, 8, 8, bit(7));
	setFn(g, 7, 8, bit(8));
	for (let i = 9; i < 15; i++) setFn(g, 14 - i, 8, bit(i));
	for (let i = 0; i < 8; i++) setFn(g, g.size - 1 - i, 8, bit(i));
	for (let i = 8; i < 15; i++) setFn(g, 8, g.size - 15 + i, bit(i));
	setFn(g, 8, g.size - 8, true); // dunkles Modul
}

function functionPatterns(version: number): Grid {
	const size = version * 4 + 17;
	const g: Grid = { size, m: [...Array(size)].map(() => new Array<boolean>(size).fill(false)), fn: [...Array(size)].map(() => new Array<boolean>(size).fill(false)) };
	for (let i = 0; i < size; i++) {
		setFn(g, 6, i, i % 2 === 0);
		setFn(g, i, 6, i % 2 === 0);
	}
	for (const [cx, cy] of [
		[3, 3],
		[size - 4, 3],
		[3, size - 4],
	] as const) {
		for (let dy = -4; dy <= 4; dy++)
			for (let dx = -4; dx <= 4; dx++) {
				const x = cx + dx;
				const y = cy + dy;
				if (x < 0 || y < 0 || x >= size || y >= size) continue;
				const d = Math.max(Math.abs(dx), Math.abs(dy));
				setFn(g, x, y, d !== 2 && d !== 4);
			}
	}
	const al = alignmentPositions(version);
	for (let i = 0; i < al.length; i++)
		for (let j = 0; j < al.length; j++) {
			if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
			for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) setFn(g, al[i]! + dx, al[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
		}
	drawFormat(g, "L", 0); // reserviert; echte Bits je Maske
	if (version >= 7) {
		const bits = versionBits(version);
		for (let i = 0; i < 18; i++) {
			const dark = ((bits >>> i) & 1) === 1;
			const a = size - 11 + (i % 3);
			const b = Math.floor(i / 3);
			setFn(g, a, b, dark);
			setFn(g, b, a, dark);
		}
	}
	return g;
}

function drawCodewords(g: Grid, cw: number[]): void {
	let i = 0;
	for (let right = g.size - 1; right >= 1; right -= 2) {
		if (right === 6) right = 5;
		for (let vert = 0; vert < g.size; vert++)
			for (let j = 0; j < 2; j++) {
				const x = right - j;
				const up = ((right + 1) & 2) === 0;
				const y = up ? g.size - 1 - vert : vert;
				if (!g.fn[y]![x] && i < cw.length * 8) {
					g.m[y]![x] = ((cw[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
					i++;
				}
			}
	}
}

function applyMask(g: Grid, mask: number): void {
	const f = MASKS[mask]!;
	for (let y = 0; y < g.size; y++) for (let x = 0; x < g.size; x++) if (!g.fn[y]![x] && f(x, y)) g.m[y]![x] = !g.m[y]![x];
}

/** Strafpunkte nach den vier Regeln (Läufe, 2×2-Blöcke, Suchmuster-Ähnliches, Verhältnis). */
export function penalty(m: boolean[][]): number {
	const size = m.length;
	let p = 0;
	const lines: boolean[][] = [];
	for (let y = 0; y < size; y++) lines.push(m[y]!);
	for (let x = 0; x < size; x++) lines.push(m.map((r) => r[x]!));
	const pat = [true, false, true, true, true, false, true];
	for (const l of lines) {
		let run = 1;
		for (let i = 1; i <= size; i++) {
			if (i < size && l[i] === l[i - 1]) run++;
			else {
				if (run >= 5) p += 3 + run - 5;
				run = 1;
			}
		}
		for (let i = 0; i + 7 <= size; i++) {
			if (!pat.every((v, k) => l[i + k] === v)) continue;
			const light = (from: number) => [0, 1, 2, 3].every((k) => from + k < 0 || from + k >= size || !l[from + k]);
			if (light(i - 4)) p += 40;
			if (light(i + 7)) p += 40;
		}
	}
	for (let y = 0; y + 1 < size; y++)
		for (let x = 0; x + 1 < size; x++) {
			const c = m[y]![x];
			if (m[y]![x + 1] === c && m[y + 1]![x] === c && m[y + 1]![x + 1] === c) p += 3;
		}
	const dark = m.reduce((a, r) => a + r.filter(Boolean).length, 0);
	const total = size * size;
	p += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
	return p;
}

/** QR-Code für einen Text; die kleinste passende Version, die Maske mit den wenigsten Strafpunkten. */
export function qrEncode(text: string, ecc: Ecc = "M"): Qr {
	const { version, data } = qrData(text, ecc);
	const cw = interleave(data, version, ecc);
	let best: { mask: number; m: boolean[][]; p: number } | undefined;
	for (let mask = 0; mask < 8; mask++) {
		const g = functionPatterns(version);
		drawCodewords(g, cw);
		applyMask(g, mask);
		drawFormat(g, ecc, mask);
		const p = penalty(g.m);
		if (!best || p < best.p) best = { mask, m: g.m, p };
	}
	return { version, ecc, mask: best!.mask, size: version * 4 + 17, modules: best!.m };
}

/**
 * Für das Terminal mit Halbblöcken (zwei Modulzeilen pro Zeile) und 4 Modulen Ruhezone.
 * `dark` = dunkler Hintergrund: helle Module werden als Block gezeichnet.
 */
export function qrTerminal(q: Qr, darkBackground = true): string {
	const quiet = 4;
	const n = q.size + 2 * quiet;
	const light = (x: number, y: number) => {
		const xx = x - quiet;
		const yy = y - quiet;
		const d = xx >= 0 && yy >= 0 && xx < q.size && yy < q.size && q.modules[yy]![xx]!;
		return darkBackground ? !d : d;
	};
	const rows: string[] = [];
	for (let y = 0; y < n; y += 2) {
		let s = "";
		for (let x = 0; x < n; x++) {
			const top = light(x, y);
			const bottom = y + 1 < n && light(x, y + 1);
			s += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
		}
		rows.push(s);
	}
	return rows.join("\n");
}
