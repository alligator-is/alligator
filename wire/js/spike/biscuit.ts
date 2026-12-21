// Spike 3.0 (PLANUNG 5.2): Biscuit-Tokens nach SPEC 8.3 ausstellen und prüfen, gleich wie
// go/cmd/biscuitspike und rust/examples/biscuit_spike.rs.
//
//   node spike/biscuit.ts issue <ordner>    # schreibt js-*.bc
//   node spike/biscuit.ts verify <ordner>   # prüft alle *.bc
//
// biscuit-wasm lädt sein WASM über einen ESM-Import (in Node 24 „experimental“). Hier wird
// das Modul stattdessen selbst instanziiert, ohne Flag und ohne Warnung.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Bg = Record<string, any>;

async function loadBiscuit(): Promise<Bg> {
	const main = fileURLToPath(import.meta.resolve("@biscuit-auth/biscuit-wasm"));
	const dir = dirname(main);
	const bg: Bg = await import(pathToFileURL(join(dir, "biscuit_bg.js")).href);
	const mod = await WebAssembly.compile(readFileSync(join(dir, "biscuit_bg.wasm")));
	const imports: Record<string, Bg> = { "./biscuit_bg.js": bg };
	for (const { module } of WebAssembly.Module.imports(mod)) {
		imports[module] ??= await import(pathToFileURL(join(dir, module)).href); // snippets/…/inline0.js
	}
	const instance = await WebAssembly.instantiate(mod, imports);
	bg.__wbg_set_wasm(instance.exports);
	(instance.exports as any).__wbindgen_start?.();
	return bg;
}

const PEER = "ed01aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "ed01bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const AUTHORITY = `holder(hex:${PEER});
right("echo");
right_prefix("kontakte.");
group("admins");
check if time($t), $t < 2027-06-30T00:00:00Z;`;
const ATTENUATION = `check if method($m), $m.starts_with("kontakte.");`;
const V31 = `check if method($m), $m != "kontakte.geheim";`;
const BOMB = `holder(hex:${PEER}); right("echo");\n${Array.from({ length: 40 }, (_, i) => `a(${i});`).join("\n")}\np($x, $y, $z) <- a($x), a($y), a($z);`;

const CASES: Array<[string, string, string, string]> = [
	["echo", PEER, "echo", "2026-12-20T12:00:00Z"],
	["kontakte.list", PEER, "kontakte.list", "2026-12-20T12:00:00Z"],
	["status-gruppe", PEER, "status", "2026-12-20T12:00:00Z"],
	["fremd", PEER, "fremd", "2026-12-20T12:00:00Z"],
	["anderer-peer", OTHER, "echo", "2026-12-20T12:00:00Z"],
	["abgelaufen", PEER, "kontakte.list", "2027-07-01T00:00:00Z"],
	["geheim", PEER, "kontakte.geheim", "2026-12-20T12:00:00Z"],
];

const authorizerCode = (peer: string, method: string, time: string) => `peer(hex:${peer}); method("${method}"); time(${time});
group_right("admins", "status");
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;`;

/** Liest Protobuf-Felder (nur varint und length-delimited, mehr braucht Biscuit hier nicht). */
function fields(buf: Uint8Array): Array<{ no: number; varint?: number; bytes?: Uint8Array }> {
	const out: Array<{ no: number; varint?: number; bytes?: Uint8Array }> = [];
	let i = 0;
	const varint = () => {
		let v = 0;
		let shift = 0;
		for (;;) {
			const b = buf[i++];
			v += (b & 0x7f) * 2 ** shift;
			if (b < 0x80) return v;
			shift += 7;
		}
	};
	while (i < buf.length) {
		const key = varint();
		const no = Math.floor(key / 8);
		const wire = key & 7;
		if (wire === 0) out.push({ no, varint: varint() });
		else if (wire === 2) {
			const n = varint();
			out.push({ no, bytes: buf.subarray(i, i + n) });
			i += n;
		} else if (wire === 5) i += 4;
		else if (wire === 1) i += 8;
		else throw new Error(`Protobuf: wire type ${wire}`);
	}
	return out;
}

/** Version jedes Blocks: Biscuit{authority=2, blocks=3} → SignedBlock{block=1} → Block{version=3}. */
function blockVersions(token: Uint8Array): number[] {
	return fields(token)
		.filter((f) => f.no === 2 || f.no === 3)
		.map((signed) => {
			const block = fields(signed.bytes!).find((f) => f.no === 1)!.bytes!;
			return fields(block).find((f) => f.no === 3)?.varint ?? 0;
		});
}

function short(e: unknown): string {
	const s = typeof e === "string" ? e : JSON.stringify(e) ?? String(e);
	if (/RunLimit|limit|Timeout/i.test(s)) return "fehler(grenze)";
	if (/FailedLogic|Unauthorized|NoMatchingPolicy|policy/i.test(s)) return "deny";
	return `fehler(${s.slice(0, 60)})`;
}

const b = await loadBiscuit();
const root = b.PrivateKey.fromBytes(new Uint8Array(32).fill(7), b.SignatureAlgorithm.Ed25519);
const [cmd, dir] = process.argv.slice(2);

if (cmd === "issue") {
	const build = (code: string) => {
		const bb = b.Biscuit.builder();
		bb.addCode(code);
		return bb.build(root);
	};
	const append = (t: any, code: string) => {
		const blk = b.Biscuit.block_builder();
		blk.addCode(code);
		return t.appendBlock(blk);
	};
	const write = (name: string, f: () => any) => {
		try {
			const data: Uint8Array = f().toBytes();
			writeFileSync(join(dir, `js-${name}.bc`), data);
			console.log(`js-${name}: ${data.length} Byte`);
		} catch (e) {
			console.log(`js-${name}: nicht ausgestellt: ${short(e)}`);
		}
	};
	const basic = build(AUTHORITY);
	write("basic", () => basic);
	write("att", () => append(basic, ATTENUATION));
	write("v31", () => append(basic, V31));
	write("bomb", () => build(BOMB));
} else if (cmd === "bench") {
	const t = b.Biscuit.fromBytes(new Uint8Array(readFileSync(join(dir, "js-basic.bc"))), root.getPublicKey());
	const limits = { max_facts: 1000, max_iterations: 100, max_time_micro: 5000 };
	const run = (code: string) => {
		const start = performance.now();
		const ab = new b.AuthorizerBuilder();
		ab.setLimits(limits);
		ab.addCode(code);
		ab.buildAuthenticated(t).authorize();
		return performance.now() - start;
	};
	const [, peer, method, time] = CASES[0];
	const code = authorizerCode(peer, method, time);
	const n = 2000;
	let sum = 0;
	let max = 0;
	let failed = 0;
	for (let i = 0; i < n; i++) {
		const start = performance.now();
		try {
			run(code);
		} catch {
			failed++;
			if (failed === 1) console.log(`js: erste Ablehnung bei Lauf ${i + 1} nach ${Math.round((performance.now() - start) * 1000)} µs`);
		}
		const d = performance.now() - start;
		sum += d;
		max = Math.max(max, d);
	}
	console.log(`js: Prüfung inkl. Parsen der Policies ${Math.round((sum / n) * 1000)} µs im Mittel, max ${Math.round(max * 1000)} µs (${n} Läufe, ${failed} wegen Zeitgrenze abgelehnt)`);
	for (const k of [900, 1200]) {
		const local = Array.from({ length: k }, (_, i) => `group_right("g${i}", "m${i}");`).join("\n");
		let r = "allow";
		try {
			run(`${local}\n${authorizerCode(PEER, "status", "2026-12-20T12:00:00Z")}`);
		} catch (e) {
			r = short(e);
		}
		console.log(`js: ${k} lokale group_right-Facts → ${r}`);
	}
} else {
	const pub = root.getPublicKey();
	for (const f of readdirSync(dir).filter((n) => n.endsWith(".bc")).sort()) {
		const name = f.slice(0, -3);
		const data = new Uint8Array(readFileSync(join(dir, f)));
		let t: any;
		try {
			t = b.Biscuit.fromBytes(data, pub);
		} catch (e) {
			console.log(`${name}: abgelehnt beim Lesen: ${short(e)}`);
			continue;
		}
		const out = CASES.map(([c, peer, method, time]) => {
			try {
				const ab = new b.AuthorizerBuilder();
				ab.addCode(authorizerCode(peer, method, time));
				ab.buildAuthenticated(t).authorize();
				return `${c}=allow`;
			} catch (e) {
				return `${c}=${short(e)}`;
			}
		});
		const ids = (t.getRevocationIdentifiers() as Array<Uint8Array | string>).map((id) => (typeof id === "string" ? id.slice(0, 12) : Buffer.from(id.subarray(0, 6)).toString("hex")));
		console.log(`${name}: ${data.length} Byte, ${t.countBlocks()} Blöcke, Versionen [${blockVersions(data).join(", ")}] | ${out.join(" ")} | widerruf ${ids.join(",")}`);
	}
}
