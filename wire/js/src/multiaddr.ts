/**
 * Multiaddr (SPEC 2): binär eine Folge von (varint Code, Wert), im Text `/name/wert/…`.
 * Nur die Teilmenge aus Phase 4 und die Relay-Adresse (SPEC 10); ohne fremde Bibliothek.
 */
import { wireError } from "./errors.ts";
import { parsePeerId, parsePeerIdText, peerIdText } from "./identity.ts";
import type { HandshakeConfig } from "./noise.ts";
import { connectHello, close, type Address, type SecureConn } from "./transport.ts";
import type { Hello } from "./hello.ts";

export const MA = { ip4: 0x04, tcp: 0x06, ip6: 0x29, dns: 0x35, dns4: 0x36, dns6: 0x37, unix: 0x0190, "alg-relay": 0x300003 } as const;
export type MaName = keyof typeof MA;

/** Größte erlaubte binäre Multiaddr in Byte. */
export const MAX_MULTIADDR_LEN = 512;
const MAX_DNS_LEN = 253;
/** Versatz zwischen zwei Verbindungsversuchen (Happy Eyeballs, SPEC 2). */
export const HAPPY_EYEBALLS_MS = 250;

/** Feste Länge des Werts in Byte, -1 = mit Längenpräfix. */
const SIZE: Record<MaName, number> = { ip4: 4, tcp: 2, ip6: 16, dns: -1, dns4: -1, dns6: -1, unix: -1, "alg-relay": -1 };
const BY_CODE = new Map<number, MaName>(Object.entries(MA).map(([n, c]) => [c, n as MaName]));

const maError = (m: string) => wireError("multiaddr", `ungültige Multiaddr: ${m}`);

export type MaComponent = { name: MaName; value: Uint8Array };

function readUvarint(b: Uint8Array, at: number): [number, number] {
	let v = 0;
	for (let i = 0; at + i < b.length && i < 9; i++) {
		const x = b[at + i]!;
		v += (x & 0x7f) * 2 ** (7 * i);
		if ((x & 0x80) === 0) {
			if (i > 0 && x === 0) throw maError("varint nicht minimal");
			return [v, i + 1];
		}
	}
	throw maError("varint abgeschnitten");
}

function uvarint(n: number): number[] {
	const out: number[] = [];
	while (n >= 0x80) {
		out.push((n % 0x80) | 0x80);
		n = Math.floor(n / 0x80);
	}
	out.push(n);
	return out;
}

/** Zerlegt und prüft eine binäre Multiaddr. */
export function multiaddrComponents(b: Uint8Array): MaComponent[] {
	if (b.length === 0) throw maError("leer");
	if (b.length > MAX_MULTIADDR_LEN) throw maError(`länger als ${MAX_MULTIADDR_LEN} Byte`);
	const out: MaComponent[] = [];
	for (let i = 0; i < b.length; ) {
		const [code, n] = readUvarint(b, i);
		i += n;
		const name = BY_CODE.get(code);
		if (!name) throw maError(`unbekannter Code 0x${code.toString(16)}`);
		let size = SIZE[name];
		if (size < 0) {
			const [l, m] = readUvarint(b, i);
			i += m;
			if (l > b.length - i) throw maError(`${name}: Wert abgeschnitten`);
			size = l;
		} else if (size > b.length - i) throw maError(`${name}: Wert abgeschnitten`);
		const value = b.subarray(i, i + size);
		i += size;
		checkValue(name, value);
		if (out.at(-1)?.name === "unix") throw maError("unix muss am Ende stehen");
		out.push({ name, value });
	}
	return out;
}

function checkValue(name: MaName, v: Uint8Array): void {
	switch (name) {
		case "dns":
		case "dns4":
		case "dns6":
			if (!isDnsName(v)) throw maError(`${name}: kein DNS-Name (Labels aus Buchstaben, Ziffern und -, höchstens ${MAX_DNS_LEN} Zeichen)`);
			break;
		case "unix": {
			let s: string;
			try {
				s = new TextDecoder("utf-8", { fatal: true }).decode(v);
			} catch {
				throw maError("unix: Pfad ungültig");
			}
			if (v.length < 2 || s[0] !== "/" || s.includes("\0")) throw maError("unix: Pfad ungültig");
			break;
		}
		case "alg-relay":
			try {
				parsePeerId(v);
			} catch (e) {
				throw maError(`alg-relay: ${(e as Error).message}`);
			}
	}
}

/** 1 bis 253 Zeichen, Labels mit 1 bis 63 Zeichen aus Buchstaben, Ziffern und `-`, nicht am Rand (LDH, RFC 1123). */
function isDnsName(v: Uint8Array): boolean {
	if (v.length === 0 || v.length > MAX_DNS_LEN || v.some((c) => c > 0x7e)) return false;
	return latin(v)
		.split(".")
		.every((l) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(l));
}

const latin = (v: Uint8Array) => String.fromCharCode(...v);

/** Kanonische Textform einer binären Multiaddr. */
export function multiaddrText(b: Uint8Array): string {
	let s = "";
	for (const c of multiaddrComponents(b)) {
		s += "/" + c.name;
		switch (c.name) {
			case "ip4":
				s += "/" + c.value.join(".");
				break;
			case "ip6":
				s += "/" + ip6Text(c.value);
				break;
			case "tcp":
				s += "/" + ((c.value[0]! << 8) | c.value[1]!);
				break;
			case "unix":
				s += new TextDecoder().decode(c.value);
				break;
			case "alg-relay":
				s += "/" + peerIdText(c.value);
				break;
			default:
				s += "/" + latin(c.value);
		}
	}
	return s;
}

/** Liest die Textform und gibt die binäre Form. */
export function parseMultiaddr(s: string): Uint8Array {
	if (!s.startsWith("/")) throw maError("muss mit / beginnen");
	const parts = s.slice(1).split("/");
	const out: number[] = [];
	for (let i = 0; i < parts.length; i++) {
		const name = parts[i]!;
		if (!Object.hasOwn(MA, name)) throw maError(`unbekanntes Protokoll ${JSON.stringify(name)}`);
		const n = name as MaName;
		let v: Uint8Array;
		if (n === "unix") {
			v = new TextEncoder().encode("/" + parts.slice(i + 1).join("/"));
			i = parts.length;
		} else {
			if (i + 1 >= parts.length) throw maError(`${n}: Wert fehlt`);
			v = textValue(n, parts[++i]!);
		}
		out.push(...uvarint(MA[n]));
		if (SIZE[n] < 0) out.push(...uvarint(v.length));
		out.push(...v);
	}
	const b = new Uint8Array(out);
	multiaddrComponents(b);
	return b;
}

/** Dezimalzahl ohne Vorzeichen und ohne führende Nullen. */
function decimal(s: string, max: number): number | undefined {
	if (!/^(0|[1-9][0-9]{0,4})$/.test(s)) return undefined;
	const n = Number(s);
	return n <= max ? n : undefined;
}

function ip4Bytes(s: string): Uint8Array | undefined {
	const f = s.split(".");
	if (f.length !== 4) return undefined;
	const v = f.map((x) => decimal(x, 255));
	return v.every((x) => x !== undefined) ? new Uint8Array(v as number[]) : undefined;
}

/** IPv6-Text nach 16 Byte (ohne Zone; IPv4 nur in den letzten 32 Bit). */
export function ip6Bytes(s: string): Uint8Array | undefined {
	if (s.includes("%")) return undefined;
	let tail: number[] = [];
	if (s.includes(".")) {
		// IPv4 in den letzten 32 Bit: "…:a.b.c.d"; davor bleibt "::" stehen, ein einzelnes ":" fällt weg
		const colon = s.lastIndexOf(":");
		const v4 = colon < 0 ? undefined : ip4Bytes(s.slice(colon + 1));
		if (!v4) return undefined;
		tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
		s = s.slice(0, colon + 1);
		if (!s.endsWith("::")) s = s.slice(0, -1);
	}
	const groups = (t: string): number[] | undefined => {
		if (t === "") return [];
		const out: number[] = [];
		for (const g of t.split(":")) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
			out.push(parseInt(g, 16));
		}
		return out;
	};
	const halves = s.split("::");
	let words: number[];
	if (halves.length === 1) {
		const g = groups(halves[0]!);
		if (!g) return undefined;
		words = [...g, ...tail];
		if (words.length !== 8) return undefined;
	} else if (halves.length === 2) {
		const a = groups(halves[0]!);
		const b = groups(halves[1]!);
		if (!a || !b) return undefined;
		const fill = 8 - a.length - b.length - tail.length;
		if (fill < 1) return undefined;
		words = [...a, ...Array<number>(fill).fill(0), ...b, ...tail];
	} else return undefined;
	const out = new Uint8Array(16);
	words.forEach((w, i) => {
		out[2 * i] = w >> 8;
		out[2 * i + 1] = w & 0xff;
	});
	return out;
}

/** Kanonischer IPv6-Text (RFC 5952; IPv4-mapped als `::ffff:a.b.c.d`). */
export function ip6Text(v: Uint8Array): string {
	if (v.subarray(0, 10).every((x) => x === 0) && v[10] === 0xff && v[11] === 0xff) return "::ffff:" + v.subarray(12).join(".");
	const w = Array.from({ length: 8 }, (_, i) => (v[2 * i]! << 8) | v[2 * i + 1]!);
	let best = -1;
	let bestLen = 1;
	for (let i = 0; i < 8; ) {
		if (w[i] !== 0) {
			i++;
			continue;
		}
		let j = i;
		while (j < 8 && w[j] === 0) j++;
		if (j - i > bestLen) {
			best = i;
			bestLen = j - i;
		}
		i = j;
	}
	const hex = (a: number[]) => a.map((x) => x.toString(16)).join(":");
	return best < 0 ? hex(w) : hex(w.slice(0, best)) + "::" + hex(w.slice(best + bestLen));
}

function textValue(n: MaName, s: string): Uint8Array {
	switch (n) {
		case "ip4": {
			const v = ip4Bytes(s);
			if (!v) throw maError(`ip4: ${JSON.stringify(s)}`);
			return v;
		}
		case "ip6": {
			const v = ip6Bytes(s);
			if (!v) throw maError(`ip6: ${JSON.stringify(s)}`);
			return v;
		}
		case "tcp": {
			const p = decimal(s, 65535);
			if (p === undefined) throw maError(`tcp: Port ${JSON.stringify(s)}`);
			return new Uint8Array([p >> 8, p & 0xff]);
		}
		case "alg-relay":
			try {
				return new Uint8Array(parsePeerIdText(s));
			} catch (e) {
				throw maError(`alg-relay: ${(e as Error).message}`);
			}
		default:
			return new TextEncoder().encode(s);
	}
}

export type DialTarget = { network: "tcp" | "tcp4" | "tcp6" | "unix"; address: Address };

/**
 * Wie eine Multiaddr gewählt wird. Wählbar sind in Phase 4 nur `<ip4|ip6|dns|dns4|dns6>/tcp`
 * und `unix` (lokaler Transport; `/unix/\\.\pipe\…` ist eine Named Pipe unter Windows).
 */
export function dialTarget(b: Uint8Array): DialTarget {
	const cs = multiaddrComponents(b);
	if (cs.length === 1 && cs[0]!.name === "unix") {
		let p = new TextDecoder().decode(cs[0]!.value);
		if (p.startsWith("/\\\\")) p = p.slice(1);
		return { network: "unix", address: { path: p } };
	}
	if (cs.length !== 2 || cs[1]!.name !== "tcp") throw maError("nicht wählbar");
	const port = (cs[1]!.value[0]! << 8) | cs[1]!.value[1]!;
	const [h] = cs as [MaComponent];
	switch (h.name) {
		case "ip4":
			return { network: "tcp", address: { host: h.value.join("."), port } };
		case "ip6":
			return { network: "tcp", address: { host: ip6Text(h.value), port } };
		case "dns":
			return { network: "tcp", address: { host: latin(h.value), port } };
		case "dns4":
			return { network: "tcp4", address: { host: latin(h.value), port, family: 4 } };
		case "dns6":
			return { network: "tcp6", address: { host: latin(h.value), port, family: 6 } };
	}
	throw maError("nicht wählbar");
}

/**
 * Verbindet sich mit `cfg.remote` über eine Liste von Multiaddrs (Happy Eyeballs): Versuch i
 * beginnt 250 ms nach Versuch i−1 oder sofort, wenn alle laufenden gescheitert sind. Der
 * erste vollständige Handshake gewinnt; die übrigen Versuche werden sofort abgebrochen,
 * spätere Gewinner geschlossen. Nicht wählbare Adressen werden übersprungen. `signal` bricht
 * alle Versuche ab.
 */
export function connectAddrs(addrs: Uint8Array[], cfg: HandshakeConfig, local: Omit<Hello, "peerId">, delayMs = HAPPY_EYEBALLS_MS, signal?: AbortSignal): Promise<SecureConn> {
	const targets: Address[] = [];
	let firstErr: unknown;
	for (const a of addrs) {
		try {
			targets.push(dialTarget(a).address);
		} catch (e) {
			firstErr ??= e;
		}
	}
	if (targets.length === 0) return Promise.reject(firstErr ?? maError("keine Adresse"));
	// Ein Controller für alle Versuche: Gewinn, Scheitern aller oder Abbruch von außen
	const ac = new AbortController();
	const onAbort = () => ac.abort();
	if (signal?.aborted) ac.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	return new Promise<SecureConn>((resolve, reject) => {
		let next = 0;
		let running = 0;
		let done = false;
		let lastErr: unknown;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const start = () => {
			clearTimeout(timer);
			if (done || next >= targets.length) return;
			const t = targets[next++]!;
			running++;
			connectHello(t, cfg, local, undefined, ac.signal).then(
				(sc) => {
					running--;
					if (done) return close(sc);
					done = true;
					clearTimeout(timer);
					ac.abort(); // übrige Versuche sofort abbrechen
					resolve(sc);
				},
				(e: unknown) => {
					running--;
					lastErr = e;
					if (done) return;
					if (next < targets.length) start();
					else if (running === 0) {
						done = true;
						reject(lastErr);
					}
				},
			);
			if (next < targets.length) timer = setTimeout(start, delayMs);
		};
		ac.signal.addEventListener("abort", () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			reject(wireError("handshake", "Verbindungsaufbau abgebrochen"));
		});
		start();
	}).finally(() => signal?.removeEventListener("abort", onAbort));
}
