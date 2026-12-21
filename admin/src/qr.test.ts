import assert from "node:assert/strict";
import { test } from "node:test";
import { createIdentity, parseMultiaddr, ticketText } from "@alligator/wire";
import { ALPHANUMERIC, alignmentPositions, dataCodewords, type Ecc, formatBits, qrData, qrEncode, type Qr, reedSolomon, versionBits } from "./qr.ts";

test("QR: Werte aus dem Standard", () => {
	// Formatbits (Tabelle in ISO/IEC 18004, Stufen L und M)
	const L = ["111011111000100", "111001011110011", "111110110101010", "111100010011101", "110011000101111", "110001100011000", "110110001000001", "110100101110110"];
	const M = ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"];
	for (let m = 0; m < 8; m++) {
		assert.equal(formatBits("L", m).toString(2).padStart(15, "0"), L[m]);
		assert.equal(formatBits("M", m).toString(2).padStart(15, "0"), M[m]);
	}
	assert.equal(versionBits(7).toString(2).padStart(18, "0"), "000111110010010100");
	assert.deepEqual(alignmentPositions(1), []);
	assert.deepEqual(alignmentPositions(2), [6, 18]);
	assert.deepEqual(alignmentPositions(7), [6, 22, 38]);
	assert.deepEqual(alignmentPositions(14), [6, 26, 46, 66]);
	assert.deepEqual(alignmentPositions(20), [6, 34, 62, 90]);
	assert.deepEqual(alignmentPositions(32), [6, 34, 60, 86, 112, 138]);
	assert.deepEqual(alignmentPositions(40), [6, 30, 58, 86, 114, 142, 170]);
	const cap: [number, Ecc, number][] = [
		[1, "L", 19], [1, "M", 16], [1, "Q", 13], [1, "H", 9], [5, "Q", 62], [7, "L", 156], [10, "M", 216],
		[20, "M", 669], [40, "L", 2956], [40, "M", 2334], [40, "Q", 1666], [40, "H", 1276],
	];
	for (const [v, e, n] of cap) assert.equal(dataCodewords(v, e), n, `${v}-${e}`);
	// Beispiel „HELLO WORLD“, 1-Q
	const d = qrData("HELLO WORLD", "Q");
	assert.equal(d.version, 1);
	assert.deepEqual(d.data, [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236]);
	assert.deepEqual(reedSolomon(d.data, 13), [168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]);
});

// ---------------------------------------------------------------------------
// Unabhängiger Decoder für die Prüfung (eigene GF-Tabellen, eigene Funktionsflächen)

const EXP: number[] = [];
const LOG: number[] = [];
for (let i = 0, x = 1; i < 255; i++) {
	EXP[i] = x;
	LOG[x] = i;
	x <<= 1;
	if (x & 0x100) x ^= 0x11d;
}

function decode(q: Qr, blocksOf: (v: number, e: Ecc) => [number, number]): string {
	const n = q.size;
	const v = (n - 17) / 4;
	const at = (x: number, y: number) => q.modules[y]![x]!;
	// Format aus der ersten Kopie
	let f = 0;
	const pos: [number, number][] = [];
	for (let i = 0; i <= 5; i++) pos.push([8, i]);
	pos.push([8, 7], [8, 8], [7, 8]);
	for (let i = 9; i < 15; i++) pos.push([14 - i, 8]);
	pos.forEach(([x, y], i) => (f |= (at(x, y) ? 1 : 0) << i));
	let ecc: Ecc | undefined;
	let mask = -1;
	for (const e of ["L", "M", "Q", "H"] as Ecc[]) for (let m = 0; m < 8; m++) if (formatBits(e, m) === f) [ecc, mask] = [e, m];
	assert.ok(ecc, "Format nicht lesbar");
	// Funktionsflächen
	const al = alignmentPositions(v);
	const isFn = (x: number, y: number) => {
		if ((x < 9 && y < 9) || (x >= n - 8 && y < 9) || (x < 9 && y >= n - 8)) return true;
		if (x === 6 || y === 6) return true;
		if (v >= 7 && ((x >= n - 11 && x < n - 8 && y < 6) || (y >= n - 11 && y < n - 8 && x < 6))) return true;
		for (const ax of al)
			for (const ay of al) {
				if ((ax === 6 && ay === 6) || (ax === 6 && ay === al[al.length - 1]) || (ax === al[al.length - 1] && ay === 6)) continue;
				if (Math.abs(x - ax) <= 2 && Math.abs(y - ay) <= 2) return true;
			}
		return false;
	};
	const maskFn = [
		(x: number, y: number) => (x + y) % 2 === 0,
		(_x: number, y: number) => y % 2 === 0,
		(x: number) => x % 3 === 0,
		(x: number, y: number) => (x + y) % 3 === 0,
		(x: number, y: number) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
		(x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0,
		(x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
		(x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
	][mask]!;
	// Bits im Zickzack: Spaltenpaare von rechts, abwechselnd aufwärts und abwärts
	const bits: number[] = [];
	let upward = true;
	for (let col = n - 1; col > 0; col -= 2) {
		if (col === 6) col--;
		for (let k = 0; k < n; k++) {
			const y = upward ? n - 1 - k : k;
			for (const x of [col, col - 1]) if (!isFn(x, y)) bits.push((at(x, y) !== maskFn(x, y) ? 1 : 0));
		}
		upward = !upward;
	}
	const cw: number[] = [];
	for (let i = 0; i + 8 <= bits.length; i += 8) cw.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
	// Blöcke entflechten und jeden mit Syndromen prüfen
	const [nb, ecLen] = blocksOf(v, ecc!);
	const total = cw.length;
	const short = nb - (total % nb);
	const shortLen = Math.floor(total / nb);
	const blocks: number[][] = [...Array(nb)].map(() => []);
	let k = 0;
	for (let i = 0; i < shortLen - ecLen; i++) for (let b = 0; b < nb; b++) blocks[b]!.push(cw[k++]!);
	for (let b = short; b < nb; b++) blocks[b]!.push(cw[k++]!);
	for (let i = 0; i < ecLen; i++) for (let b = 0; b < nb; b++) blocks[b]!.push(cw[k++]!);
	const data: number[] = [];
	for (const blk of blocks) {
		for (let i = 0; i < ecLen; i++) {
			let s = 0;
			for (const c of blk) s = (s === 0 ? 0 : EXP[(LOG[s]! + i) % 255]!) ^ c;
			assert.equal(s, 0, "Syndrom ungleich null");
		}
		data.push(...blk.slice(0, blk.length - ecLen));
	}
	// Segment lesen
	const db = data.flatMap((b) => [7, 6, 5, 4, 3, 2, 1, 0].map((i) => (b >>> i) & 1));
	let p = 0;
	const read = (len: number) => {
		let x = 0;
		for (let i = 0; i < len; i++) x = (x << 1) | db[p++]!;
		return x;
	};
	const modeBits = read(4);
	if (modeBits === 0b0010) {
		const count = read(v < 10 ? 9 : v < 27 ? 11 : 13);
		let s = "";
		for (let i = 0; i + 1 < count; i += 2) {
			const x = read(11);
			s += ALPHANUMERIC[Math.floor(x / 45)]! + ALPHANUMERIC[x % 45]!;
		}
		if (count % 2) s += ALPHANUMERIC[read(6)]!;
		return s;
	}
	assert.equal(modeBits, 0b0100);
	const count = read(v < 10 ? 8 : 16);
	return new TextDecoder().decode(Uint8Array.from({ length: count }, () => read(8)));
}

// Blöcke und Korrekturlänge aus der Kapazität: EC-Länge pro Block ist ganzzahlig und für
// alle Blöcke gleich; aus Datenkapazität und Rohkapazität ergibt sich EC gesamt.
const BLOCKS_KNOWN: Record<string, [number, number]> = {
	"1-M": [1, 10], "2-M": [1, 16], "3-M": [1, 26], "4-M": [2, 18], "5-M": [2, 24], "6-M": [4, 16], "7-M": [4, 18], "8-M": [4, 22],
	"9-M": [5, 22], "10-M": [5, 26], "1-L": [1, 7], "3-L": [1, 15], "5-L": [1, 26], "6-L": [2, 18], "1-Q": [1, 13], "1-H": [1, 17], "2-H": [1, 28],
};

test("QR: erzeugen und unabhängig zurücklesen", () => {
	const id = createIdentity(new Uint8Array(32).fill(1), "classic");
	const ticket = ticketText({ peerId: id.peerId, addrs: [parseMultiaddr("/ip4/203.0.113.7/tcp/4100")] }).toUpperCase();
	const cases: [string, Ecc][] = [
		["HELLO WORLD", "M"],
		["HELLO WORLD", "L"],
		["HELLO WORLD", "Q"],
		["HELLO WORLD", "H"],
		[ticket, "M"],
		[ticket.toLowerCase(), "M"],
		["A".repeat(300), "M"],
		["7".repeat(140), "L"],
		["Grüezi – ein Ticket", "M"],
	];
	for (const [text, ecc] of cases) {
		const q = qrEncode(text, ecc);
		const key = `${q.version}-${ecc}`;
		assert.ok(BLOCKS_KNOWN[key], `Blocktabelle für ${key} fehlt im Test`);
		assert.equal(decode(q, () => BLOCKS_KNOWN[key]!), text, `${text.slice(0, 20)} ${key}`);
	}
});
