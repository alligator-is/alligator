/**
 * Interop (Abnahme von Phase 1 und 1b nach PLANUNG 3.2 und 3.3): startet die Test-Peers in
 * TypeScript, Go und Rust und verbindet jede Sprache als Client mit jeder als Server
 * (9 Kombinationen), in den Profilen classic und pq. Pro Kombination laufen vier Prüfungen:
 *
 * - Aufrufe: Server Stufe 0, Client Stufe 1, beide wenden Stufe 1 an. echo mit
 *   verschiedenen Werten, 404, 400, $describe, Rückruf vom Responder zum Initiator,
 *   100 × echo und 50 gleichzeitige Aufrufe (gebündelt).
 * - Bytes Stufe 0 und Bytes Stufe 1: Der Client läuft über einen zählenden Proxy (Light-
 *   Version des Proxys aus SPEC A.4), ohne token-refs, mit echo("hi") kalt und warm.
 *   Erwartet im Profil classic: Handshake 222 Byte und echo warm 26/24 Byte (Stufe 0);
 *   498 Byte und 82/82 Byte (Stufe 1). Im Profil pq kennt der Client anfangs keinen
 *   Schlüssel: erster Kontakt 9632 Byte (Abruf und Aufbau mit static-ek-i), danach ein
 *   zweiter Aufbau im Normalfall mit 4720 Byte; Stufe 1: 10180 und 4994 Byte. echo warm
 *   wie bei classic (SPEC 4.1).
 * - Negativ: falscher appKey, falsche Peer-ID, Metadaten-Stufe 2 (noch nicht umgesetzt,
 *   SPEC 4) und das jeweils andere Profil scheitern; der Server antwortet danach weiter.
 * - Phase 2 (Abnahme PLANUNG 4.3, Methoden in js/src/bin/phase2.ts): Source und Sink mit
 *   10 000 Items, Duplex-Echo mit 1000, NOTIFY, Abbruch mitten im Burst, Abbruch-Sturm
 *   mit 100 Streams, langsamer Leser (der Sender bleibt bei 16 bzw. 24 Items stehen),
 *   65 gleichzeitige Aufrufe (genau einer bekommt 429).
 * - Stream-Bytes: 100 × "hi" in einem Source-Stream über den zählenden Proxy, als
 *   Differenz zu 0 Items: Noise-Nachrichten und Bytes Server → Client.
 *
 * Dazu pro Server mit rohen Frames aus TypeScript: Credit-Verletzung (17 Items ohne
 * Credit) ergibt ERROR 400; nach einem Abbruch kommt genau ein abschließendes ERROR 499,
 * danach trägt die neu vergebene ID nur Frames des neuen Aufrufs. Und im Profil classic
 * eine Lastprüfung der Grenzen aus S1 mit den Standardwerten (SPEC 9.2): 12 Handshakes
 * auf einmal → 10 angenommen (10/s pro IP); eine Sekunde später 6 weitere → 16 offen;
 * die 17. Verbindung derselben IP wird abgelehnt; nach dem Schließen geht es wieder.
 *
 * Zugang (Abnahme PLANUNG 3.4, Profil classic): Der Admin (TypeScript) stellt für den Client
 * ein Token mit right("echo") aus; jeder Server läuft im geschlossenen Modus mit diesem Root,
 * jeder Client legt es vor. Pro Kombination: ohne Token schließt der Server nach der Frist,
 * mit Token im HELLO (über $token geholt) ist echo erlaubt und callback 403, und ein mit
 * $present nachgereichtes Token lässt einen zurückgestellten Aufruf durch.
 *
 * Abnahme Phase 3 (PLANUNG 5.3, Profil classic): pro Kombination das Beispiel aus SPEC 8.9
 * (Token mit group("admins") und right("echo"), beim Server group_prefix/group_right,
 * kontakte.put und lb.addrs erlaubt, callback 403); ein Token mit `!=` (Datalog v3.1) wird
 * von jedem Server abgelehnt, ohne Manifest geschlossen und mit demselben Ergebnis ins
 * Audit-Log geschrieben; eine warme Verbindung mit Token kostet höchstens 18 Byte mehr im
 * Handshake und keine weitere Nachricht. Pro Server: ohne Token mit der Standardfrist
 * höchstens 10 s bis zum Schließen, kein Manifest.
 *
 * Knoten aus node.json (PLANUNG 3b.0, Profil classic): Jeder Server startet nur mit
 * `--config` (Root, access.datalog mit Gruppenrechten, admissionS 1); jeder Client prüft
 * das Beispiel aus 8.9 und ohne Token die kurze Frist; danach liegen das Token in
 * `tokens/` (mit dem Admin-Token zwei) und die Einträge in `audit/` neben der Datei. Danach fragt jeder Client mit
 * einem Token `right_prefix("admin.")` die Admin-API ab (3b.1); die Antworten aller
 * Server und Clients müssen gleich sein. Schreibend (3b.2, `adminRemote: true`): mit dem
 * Präfix-Token sind admin.roots.* und admin.config.set verboten (403), mit einem Token, das
 * sie mit right("…") einzeln nennt, erlaubt; die Zeilen aller Clients sind gleich. Nach einem
 * Neustart stehen die Änderungen in node.json und access.datalog und gelten weiter.
 * Lokaler Transport (3b.3): Jeder Server lauscht zusätzlich auf einer Named Pipe bzw. einem
 * Unix-Socket; jeder Client fügt dort ohne Token einen Root hinzu und entfernt ihn wieder,
 * nach dem Neustart, mit derselben Zeile in allen Sprachen. Dieselbe Zeile enthält (3b.4) den
 * Hash von `$describe` und den Verstoß gegen das Schema von `admin.config.set`.
 *
 * Aufruf aus dem Projektordner:
 *
 *   node interop/run.ts
 *
 * Braucht `go` und `cargo` im PATH; baut die Peers vorher.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, connect, type AddressInfo, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fromHex, toHex } from "../js/src/bytes.ts";
import { decodeSequence, decodeValue } from "../js/src/cbor.ts";
import { auditEntryFromValue } from "../js/src/audit.ts";
import { decodeFrames, encodeFrames, type Frame } from "../js/src/frames.ts";
import { connectHello, recv, send } from "../js/src/transport.ts";
import { createIdentity, parsePeerIdText, peerIdText } from "../js/src/identity.ts";
import { createRoot, inspectToken, issueToken, rootIdEd25519, rootIdText, signRevocation, tokenText, type IssuedToken } from "../js/src/roots.ts";
import { loadBiscuit, tokenPrecheck } from "../js/src/biscuit.ts";
import { servePkarrRelay } from "../js/src/pkarr.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const SERVER_SEED = "02".repeat(32);
const CLIENT_SEED = "01".repeat(32);
type Profile = "classic" | "pq";
const otherPeer = (p: Profile) => peerIdText(createIdentity(fromHex("03".repeat(32)), p).peerId);

type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/peer${exe}`, "./cmd/peer"], "go"],
		["cargo", ["build", "--quiet", "--bin", "peer"], "rust"],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`Bauen fehlgeschlagen: ${cmd} ${args.join(" ")}`);
	}
}

function command(lang: Lang): [string, string[]] {
	if (lang === "ts") return [process.execPath, [root + "js/src/bin/peer.ts"]];
	if (lang === "go") return [root + `go/bin/peer${exe}`, []];
	return [root + `rust/target/debug/peer${exe}`, []];
}

type Server = { child: ChildProcess; host: string; port: number; peerId: string; profile: Profile; mdnsPort?: number };

async function startServer(lang: Lang, profile: Profile, tokens: number, extra: string[] = [], seed = SERVER_SEED): Promise<Server> {
	const [cmd, base] = command(lang);
	const child = spawn(cmd, [...base, "--listen", "127.0.0.1:0", "--seed", seed, "--profile", profile, "--level", "0", "--tokens", String(tokens), ...extra], { stdio: ["ignore", "pipe", "inherit"] });
	const line = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", () => reject(new Error(`${lang}-Server beendet`)));
	});
	const [, addr, peerId, ...rest] = line.split(" ");
	const i = addr!.lastIndexOf(":");
	const mdns = rest.find((x) => x.startsWith("mdns="));
	return { child, host: addr!.slice(0, i), port: Number(addr!.slice(i + 1)), peerId: peerId!, profile, mdnsPort: mdns ? Number(mdns.slice(5)) : undefined };
}

type Run = { code: number | null; out: string };

/** Startet einen Client (asynchron, damit der Proxy im selben Prozess weiterläuft). */
function runClient(lang: Lang, port: number, args: string[], timeoutMs = 30_000, connectAs = `127.0.0.1:${port}`): Promise<Run> {
	const [cmd, base] = command(lang);
	const child = spawn(cmd, [...base, "--connect", connectAs, "--seed", CLIENT_SEED, ...args]);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const timer = setTimeout(() => {
		out += " (Zeitüberschreitung)";
		child.kill();
	}, timeoutMs);
	return new Promise((resolve) =>
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code, out: out.trim() });
		}),
	);
}

type Proxy = { port: number; c2s: number[]; s2c: number[]; close: () => void };

/** Zählt die Größe jeder Noise-Nachricht (2 Byte Länge + Inhalt) in beiden Richtungen. */
async function startProxy(target: Server): Promise<Proxy> {
	const p: Proxy = { port: 0, c2s: [], s2c: [], close: () => {} };
	const sockets: Socket[] = [];
	const counter = (sizes: number[]) => {
		let buf = Buffer.alloc(0);
		return (d: Buffer) => {
			buf = Buffer.concat([buf, d]);
			while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
				const n = 2 + buf.readUInt16BE(0);
				sizes.push(n);
				buf = buf.subarray(n);
			}
		};
	};
	const server = createServer((client) => {
		const upstream = connect(target.port, target.host);
		sockets.push(client, upstream);
		const up = counter(p.c2s);
		const down = counter(p.s2c);
		client.on("data", (d: Buffer) => (up(d), upstream.write(d)));
		upstream.on("data", (d: Buffer) => (down(d), client.write(d)));
		client.on("end", () => upstream.end());
		upstream.on("end", () => client.end());
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	p.port = (server.address() as AddressInfo).port;
	p.close = () => {
		for (const s of sockets) s.destroy();
		server.close();
	};
	return p;
}

type Cell = { ok: boolean; text: string; detail?: string };

async function checkCalls(client: Lang, s: Server): Promise<Cell> {
	const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", s.profile, "--level", "1"]);
	const ok = r.code === 0 && r.out === "ok level=1";
	return { ok, text: ok ? "ok" : "FEHLER", detail: r.out };
}

/**
 * Byte-Zählung nach PLANUNG 3.2: Handshake und echo("hi") warm. Im Profil pq: erster
 * Kontakt über zwei Verbindungen (Abruf, dann Aufbau), danach ein zweiter Aufbau.
 */
async function checkBytes(client: Lang, s: Server, level: number, handshake: number, call: number, done: number, warmHandshake = 0): Promise<Cell> {
	const p = await startProxy(s);
	try {
		const r = await runClient(client, p.port, ["--remote", s.peerId, "--profile", s.profile, "--level", String(level), "--tokens", "0", "--measure"]);
		await new Promise((res) => setTimeout(res, 50)); // letzte Bytes durch den Proxy
		const pq = s.profile === "pq";
		const n = pq ? 2 : 1; // Handshake-Nachrichten je Richtung vor den Aufrufen
		const hs = p.c2s.slice(0, n).reduce((x, y) => x + y, 0) + p.s2c.slice(0, n).reduce((x, y) => x + y, 0);
		const last = pq ? -2 : -1;
		const warm = [p.c2s.at(last) ?? 0, p.s2c.at(last) ?? 0];
		const again = pq ? (p.c2s.at(-1) ?? 0) + (p.s2c.at(-1) ?? 0) : 0;
		const count = pq ? 6 : 4;
		const ok = r.code === 0 && r.out === `ok level=${level}` && p.c2s.length === count && p.s2c.length === count && hs === handshake && warm[0] === call && warm[1] === done && again === warmHandshake;
		return { ok, text: `${hs}${pq ? `+${again}` : ""} ${warm[0]}/${warm[1]}`, detail: `${r.out}; hin ${p.c2s.join(",")}; zurück ${p.s2c.join(",")}` };
	} finally {
		p.close();
	}
}

async function checkNegative(client: Lang, s: Server): Promise<Cell> {
	const p = ["--profile", s.profile];
	const wrongKey = await runClient(client, s.port, ["--remote", s.peerId, ...p, "--app-key", "falsch", "--measure"], 15_000);
	const wrongPeer = await runClient(client, s.port, ["--remote", otherPeer(s.profile), ...p, "--measure"], 15_000);
	const level2 = await runClient(client, s.port, ["--remote", s.peerId, ...p, "--level", "2", "--measure"], 15_000);
	const other: Profile = s.profile === "pq" ? "classic" : "pq";
	const wrongProfile = await runClient(client, s.port, ["--remote", otherPeer(other), "--profile", other, "--measure"], 15_000);
	const after = await runClient(client, s.port, ["--remote", s.peerId, ...p, "--measure"]);
	const failed = (r: Run) => r.code !== 0 && !r.out.includes("Zeitüberschreitung");
	const ok = failed(wrongKey) && failed(wrongPeer) && failed(level2) && failed(wrongProfile) && after.code === 0;
	return { ok, text: ok ? "ok" : "FEHLER", detail: `appKey: ${wrongKey.out}; Peer-ID: ${wrongPeer.out}; Stufe 2: ${level2.out}; Profil: ${wrongProfile.out}; danach: ${after.out}` };
}

async function checkPhase2(client: Lang, s: Server): Promise<Cell> {
	// Neues Fenster für die Handshake-Rate (9.2: 10 pro Sekunde und IP): „Negativ“ davor
	// braucht im Profil pq bis zu zehn Handshakes, schnelle Clients (Go) schaffen das in
	// unter einer Sekunde, und der Server würde Phase 2 zu Recht abweisen.
	await new Promise((r) => setTimeout(r, 1100));
	const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", s.profile, "--phase2"], 90_000);
	const ok = r.code === 0 && r.out === "ok phase2";
	return { ok, text: ok ? "ok" : "FEHLER", detail: r.out };
}

/** Grenze für 100 Items "hi": die Credits erlauben 16 + 8 pro CREDIT, gebündelt. */
const MAX_STREAM_MESSAGES = 20;

async function checkStreamBytes(client: Lang, s: Server): Promise<Cell> {
	const run = async (n: number) => {
		const p = await startProxy(s);
		try {
			const r = await runClient(client, p.port, ["--remote", s.peerId, "--profile", s.profile, "--tokens", "0", "--his", String(n)]);
			await new Promise((res) => setTimeout(res, 50));
			return { r, msgs: p.s2c.length, bytes: p.s2c.reduce((x, y) => x + y, 0), up: p.c2s.length };
		} finally {
			p.close();
		}
	};
	const a = await run(0);
	const b = await run(100);
	const msgs = b.msgs - a.msgs;
	const ok = a.r.code === 0 && b.r.code === 0 && b.r.out === "ok his" && msgs > 0 && msgs <= MAX_STREAM_MESSAGES;
	return { ok, text: `${msgs} Nachr. ${b.bytes - a.bytes} B`, detail: `${a.r.out} / ${b.r.out}; Nachrichten ${a.msgs} → ${b.msgs}, zurück ${a.up} → ${b.up}` };
}

/** Prüfungen mit rohen Frames gegen einen Server (Client ist immer TypeScript). */
async function checkRaw(s: Server): Promise<Cell> {
	const sc = await connectHello({ host: s.host, port: s.port }, { profile: s.profile, appKey: "interop", seed: fromHex(CLIENT_SEED), remote: parsePeerIdText(s.peerId) }, { features: 0n, tokenRefs: [] });
	const pending: Frame[] = [];
	const next = async (): Promise<Frame> => {
		while (pending.length === 0) {
			const msg = await Promise.race([recv(sc), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Zeitüberschreitung")), 3000))]);
			pending.push(...decodeFrames(msg));
		}
		return pending.shift()!;
	};
	const notes: string[] = [];
	try {
		// Credit-Verletzung: CALL an stuck (sink, liest nie) und 17 Items ohne Credit
		send(sc, encodeFrames([{ type: "call", id: 1, method: 19, args: [] }, ...Array.from({ length: 17 }, (_, i): Frame => ({ type: "item", id: 1, value: i }))]));
		let f = await next();
		while (f.type === "credit") f = await next();
		if (f.type !== "error" || f.id !== 1 || f.code !== 400) return { ok: false, text: "FEHLER", detail: `Credit-Verletzung: ${JSON.stringify(f)}` };
		notes.push("400");
		// Abbruch: ticks bis zum Ende des Fensters lesen, dann ERROR 499
		send(sc, encodeFrames([{ type: "call", id: 1, method: 14, args: [] }]));
		let items = 0;
		while (items < 16) {
			f = await next();
			if (f.type !== "item" || f.id !== 1) return { ok: false, text: "FEHLER", detail: `ticks: ${JSON.stringify(f)}` };
			items++;
		}
		send(sc, encodeFrames([{ type: "error", id: 1, code: 499 }]));
		let late = 0;
		for (f = await next(); f.type === "item"; f = await next()) late++;
		if (f.type !== "error" || f.id !== 1 || f.code !== 499) return { ok: false, text: "FEHLER", detail: `Abbruch: ${JSON.stringify(f)}` };
		notes.push(`499 nach ${late} späten Items`);
		// dieselbe ID sofort neu: nur Frames des neuen Aufrufs (5 × "hi", DONE 5)
		send(sc, encodeFrames([{ type: "call", id: 1, method: 18, args: [5] }]));
		const got: Frame[] = [];
		do got.push((f = await next()));
		while (f.type !== "done" && f.type !== "error");
		const clean = got.length === 6 && got.slice(0, 5).every((x) => x.type === "item" && x.id === 1 && x.value === "hi") && f.type === "done" && f.result === 5;
		if (!clean) return { ok: false, text: "FEHLER", detail: `neue ID: ${JSON.stringify(got)}` };
		notes.push("ID neu ok");
		return { ok: true, text: "ok", detail: notes.join(", ") };
	} catch (e) {
		return { ok: false, text: "FEHLER", detail: `${notes.join(", ")}: ${(e as Error).message}` };
	} finally {
		sc.socket.destroy();
	}
}

/** Lastprüfung der Verbindungsgrenzen (S1) mit verschiedenen Peer-IDs von 127.0.0.1. */
async function checkLoad(s: Server): Promise<Cell> {
	const remote = parsePeerIdText(s.peerId);
	const open: Array<{ socket: { destroy(): void } }> = [];
	let seedNo = 0x10;
	const dial = async (n: number) => {
		const res = await Promise.allSettled(
			Array.from({ length: n }, () => connectHello({ host: s.host, port: s.port }, { profile: s.profile, appKey: "interop", seed: new Uint8Array(32).fill(seedNo++), remote }, { features: 0n, tokenRefs: [] })),
		);
		for (const r of res) if (r.status === "fulfilled") open.push(r.value);
		return res.filter((r) => r.status === "fulfilled").length;
	};
	const pause = () => new Promise((res) => setTimeout(res, 1100)); // neues Fenster für 10/s
	try {
		await pause();
		const burst = await dial(12);
		await pause();
		const more = await dial(6);
		await pause();
		const over = await dial(1);
		for (const c of open.splice(0)) c.socket.destroy();
		await pause();
		const again = await dial(1);
		const ok = burst === 10 && more === 6 && over === 0 && again === 1;
		return { ok, text: ok ? "ok" : "FEHLER", detail: `12 auf einmal → ${burst}, dann 6 → ${more}, die 17. → ${over}, nach dem Schließen → ${again}` };
	} finally {
		for (const c of open) c.socket.destroy();
	}
}

build();
const checks = ["Aufrufe", "Bytes Stufe 0", "Bytes Stufe 1", "Negativ", "Phase 2", "Stream-Bytes"];
const raw: Array<{ profile: Profile; server: Lang; cell: Cell; load?: Cell }> = [];
const profiles: Profile[] = process.argv.includes("--classic") ? ["classic"] : process.argv.includes("--pq") ? ["pq"] : ["classic", "pq"];
const rows: Array<{ profile: Profile; server: Lang; client: Lang; cells: Cell[] }> = [];
for (const profile of profiles) {
	for (const server of langs) {
		const withTokens = await startServer(server, profile, 1);
		const noTokens = await startServer(server, profile, 0);
		try {
			raw.push({ profile, server, cell: await checkRaw(noTokens), load: profile === "classic" ? await checkLoad(noTokens) : undefined });
			for (const client of langs) {
				const pq = profile === "pq";
				rows.push({
					profile,
					server,
					client,
					cells: [
						await checkCalls(client, withTokens),
						pq ? await checkBytes(client, noTokens, 0, 9632, 26, 24, 4720) : await checkBytes(client, noTokens, 0, 222, 26, 24),
						pq ? await checkBytes(client, noTokens, 1, 10180, 82, 82, 4994) : await checkBytes(client, noTokens, 1, 498, 82, 82),
						await checkNegative(client, withTokens),
						await checkPhase2(client, withTokens),
						await checkStreamBytes(client, noTokens),
					],
				});
			}
		} finally {
			withTokens.child.kill();
			noTokens.child.kill();
		}
	}
}

/** `--token` für die Test-Peers: hex im Profil classic, die Textform mit Siegel und Schlüssel im Profil pq (11.2). */
const tokArg = (t: IssuedToken) => (t.seal ? tokenText(t) : toHex(t.token));

// Zugang (PLANUNG 3.4): Token vom Admin in TypeScript, in beiden Profilen.
const accessRows: Array<{ profile: Profile; server: Lang; client: Lang; cell: Cell }> = [];
// Audit-Log (PLANUNG 3.6): Dateien jedes Servers aus dem Zugangs-Teil, gelesen mit TypeScript.
const auditRows: Array<{ profile: Profile; server: Lang; cell: Cell }> = [];
// Widerruf (PLANUNG 3.5): der Server fragt den Client alle 300 ms ab; danach echo 403.
const revokeRows: Array<{ profile: Profile; server: Lang; client: Lang; cell: Cell }> = [];
for (const prof of profiles) {
	const adminRoot = createRoot(fromHex("07".repeat(32)), prof);
	const holder = createIdentity(fromHex(CLIENT_SEED), prof).peerId;
	const issued = await issueToken(adminRoot, { holder, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) });
	for (const server of langs) {
		const auditDir = mkdtempSync(join(tmpdir(), `alligator-audit-${server}-`));
		const s = await startServer(server, prof, 0, ["--root", toHex(adminRoot.rootId), "--admission-ms", "300", "--audit", auditDir]);
		try {
			for (const client of langs) {
				const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", prof, "--token", tokArg(issued)]);
				const ok = r.code === 0 && r.out === "ok access";
				accessRows.push({ profile: prof, server, client, cell: { ok, text: ok ? "ok" : "FEHLER", detail: r.out } });
			}
		} finally {
			s.child.kill();
		}
		auditRows.push({ profile: prof, server, cell: checkAudit(auditDir, langs.length) });
		rmSync(auditDir, { recursive: true, force: true });
	}
	// Jede Kombination braucht ein eigenes Token: der Server kennt die früheren Widerrufe schon.
	let seq = 0;
	for (const server of langs) {
		const s = await startServer(server, prof, 0, ["--root", toHex(adminRoot.rootId), "--admission-ms", "300", "--poll-ms", "300"]);
		try {
			for (const client of langs) {
				const it = await issueToken(adminRoot, { holder, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) });
				const revocationId = (await inspectToken(it.token, adminRoot.rootId)).blocks[0]!.revocationId;
				const entry = signRevocation(adminRoot, ++seq, revocationId, Math.floor(Date.now() / 1000) + 86_400);
				const r = await runClient(client, s.port, ["--remote", s.peerId, "--profile", prof, "--token", tokArg(it), "--root", toHex(adminRoot.rootId), "--revocation", toHex(entry)]);
				const ok = r.code === 0 && r.out === "ok revoked";
				revokeRows.push({ profile: prof, server, client, cell: { ok, text: ok ? "ok" : "FEHLER", detail: r.out } });
			}
		} finally {
			s.child.kill();
		}
	}
}

/** Größe des Handshakes im Profil classic, Stufe 0, ohne Tokens (Byte-Zählung oben). */
const CLASSIC_HANDSHAKE = 222;
/** Im Profil pq: erster Kontakt (Abruf und Aufbau), Stufe 0, ohne Tokens. */
const PQ_HANDSHAKE = 9632;

// Abnahme Phase 3 (PLANUNG 5.3), in beiden Profilen.
const acceptRows: Array<{ profile: Profile; server: Lang; client: Lang; cells: Cell[] }> = [];
const closedRows: Array<{ profile: Profile; server: Lang; cell: Cell }> = [];
const v31Results: Array<{ profile: Profile; server: Lang; details: string[] }> = [];
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
for (const prof of profiles) {
	const adminRoot = createRoot(fromHex("07".repeat(32)), prof);
	const holder = createIdentity(fromHex(CLIENT_SEED), prof).peerId;
	const expires = new Date(Date.now() + 30 * 86_400_000);
	const example = await issueToken(adminRoot, { holder, groups: ["admins"], rights: ["echo"], expires });
	const plain = await issueToken(adminRoot, { holder, rights: ["echo"], expires });
	// Eine Einschränkung ändert Block 0 nicht: das Siegel bleibt gültig (8.11).
	const v31: IssuedToken = { ...plain, token: await attenuateRaw(plain.token, adminRoot.rootId, 'check if method($m), $m != "callback";') };
	if (!(() => { try { tokenPrecheck(v31.token); return false; } catch { return true; } })()) throw new Error("Token mit != besteht die Vorprüfung");
	const accessText = 'group_prefix("admins", "kontakte.");\ngroup_right("admins", "lb.addrs");';
	for (const server of langs) {
		const auditDir = mkdtempSync(join(tmpdir(), `alligator-accept-${server}-`));
		const s = await startServer(server, prof, 0, ["--root", toHex(adminRoot.rootId), "--admission-ms", "300", "--access", accessText, "--audit", auditDir]);
		try {
			for (const client of langs) {
				await sleep(1100); // neues Fenster für die Handshake-Rate (9.2)
				const base = ["--remote", s.peerId, "--profile", prof];
				const ex = await runClient(client, s.port, [...base, "--token", tokArg(example), "--example"]);
				const exCell = { ok: ex.code === 0 && ex.out === "ok example", text: ex.code === 0 && ex.out === "ok example" ? "ok" : "FEHLER", detail: ex.out };
				const v = await runClient(client, s.port, [...base, "--token", tokArg(v31), "--closed"]);
				const vOk = v.code === 0 && /^ok closed \d+$/.test(v.out);
				const vCell = { ok: vOk, text: vOk ? "zu" : "FEHLER", detail: v.out };
				acceptRows.push({ profile: prof, server, client, cells: [exCell, vCell, await checkWarmToken(client, s, plain)] });
			}
		} finally {
			s.child.kill();
		}
		const details = readdirSync(auditDir)
			.filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f))
			.flatMap((f) => decodeSequence(readFileSync(join(auditDir, f))).map((x) => auditEntryFromValue(x)))
			.filter((e) => e?.kind === "token")
			.map((e) => e!.detail);
		v31Results.push({ profile: prof, server, details });
		rmSync(auditDir, { recursive: true, force: true });
	}
	// Standardfrist (10 s): alle drei Clients gleichzeitig, ohne Token.
	for (const server of langs) {
		const s = await startServer(server, prof, 0, ["--root", toHex(adminRoot.rootId)]);
		try {
			const runs = await Promise.all(langs.map((client) => runClient(client, s.port, ["--remote", s.peerId, "--profile", prof, "--closed"])));
			const ms = runs.map((x) => Number(/^ok closed (\d+)$/.exec(x.out)?.[1] ?? NaN));
			const ok = runs.every((x) => x.code === 0) && ms.every((m) => m >= 9_000 && m <= 10_500);
			closedRows.push({ profile: prof, server, cell: { ok, text: ok ? "ok" : "FEHLER", detail: runs.map((x, i) => `${langs[i]}: ${x.out}`).join("; ") } });
		} finally {
			s.child.kill();
		}
	}
}

// Knoten aus node.json (PLANUNG 3b.0), in beiden Profilen.
const configRows: Array<{ profile: Profile; server: Lang; cells: Cell[] }> = [];
/** Ausgaben pro Profil: alle Server und Clients eines Profils müssen gleich antworten. */
const adminLines: Record<string, string[]> = {};
const writeLines: string[] = [];
const WRITE_PREFIX = "ok write roots=403 config.set=403 groups.set=0 groups=2 config=closed/1 tokens=0 rev=400";
const WRITE_EXACT = "ok write roots=1 config.set=0 groups.set=0 groups=2 config=closed/2 tokens=0 rev=400";
const LOCAL_PREFIX = "ok local roots=1/2/1 add=0 remove=0 echo=lokal describe=";
const LOCAL_SCHEMA = " schema=400 args[0].seed: unknown";
const localLines: Record<string, string[]> = {};
for (const prof of profiles) {
	const admin: string[] = (adminLines[prof] = []);
	const locals: string[] = (localLines[prof] = []);
	const adminRoot = createRoot(fromHex("07".repeat(32)), prof);
	const holder = createIdentity(fromHex(CLIENT_SEED), prof).peerId;
	const example = await issueToken(adminRoot, { holder, groups: ["admins"], rights: ["echo"], expires: new Date(Date.now() + 30 * 86_400_000) });
	const adminToken = await issueToken(adminRoot, { holder, prefixes: ["admin."], expires: new Date(Date.now() + 30 * 86_400_000) });
	const exactToken = await issueToken(adminRoot, { holder, rights: ["admin.roots.ls", "admin.config.set"], prefixes: ["admin."], expires: new Date(Date.now() + 30 * 86_400_000) });
	const otherRoot = toHex(createRoot(fromHex("08".repeat(32)), prof).rootId);
	for (const server of langs) {
		const dir = mkdtempSync(join(tmpdir(), `alligator-config-${server}-`));
		writeFileSync(join(dir, "node.seed"), SERVER_SEED + "\n");
		writeFileSync(join(dir, "access.datalog"), 'group_prefix("admins", "kontakte.");\ngroup_right("admins", "lb.addrs");\n');
		// handshakeRate hoch: Die Clients kommen hier schnell hintereinander von 127.0.0.1, im
		// Profil pq mit mehreren Handshakes pro Lauf; die Grenze von 10/s (9.2) gilt dem
		// Schutz, nicht diesem Test (sonst schlägt er je nach Lage des Sekundenfensters fehl).
		const json = { v: 1, seed: "node.seed", appKey: "interop", profile: prof, roots: [rootIdText(adminRoot.rootId)], access: "access.datalog", limits: { admissionS: 1, handshakeRate: 1000 }, adminRemote: true };
		writeFileSync(join(dir, "node.json"), JSON.stringify(json, null, "\t"));
		// eigene Adresse, damit ein anderer Knoten mit demselben Seed nicht stört
		const localAt = process.platform === "win32" ? `\\\\.\\pipe\\alligator-wire-interop-${process.pid}-${prof}-${server}` : join(dir, "node.sock");
		const s = await startServer(server, prof, 0, ["--config", join(dir, "node.json"), "--local", localAt]);
		const writeAll = async (port: number, peerId: string, token: IssuedToken) => {
			const out: string[] = [];
			for (const client of langs) out.push((await runClient(client, port, ["--remote", peerId, "--profile", prof, "--token", tokArg(token), "--admin-write"])).out);
			return out;
		};
		let write: string[] = [];
		const cells: Cell[] = [];
		try {
			for (const client of langs) {
				const base = ["--remote", s.peerId, "--profile", prof];
				const ex = await runClient(client, s.port, [...base, "--token", tokArg(example), "--example"]);
				const closed = await runClient(client, s.port, [...base, "--closed"]);
				const ms = Number(/^ok closed (\d+)$/.exec(closed.out)?.[1] ?? NaN);
				const ok = ex.out === "ok example" && ms >= 900 && ms <= 1500;
				cells.push({ ok, text: ok ? `ok ${ms} ms` : "FEHLER", detail: `${ex.out}; ${closed.out}` });
			}
			const lines: string[] = [];
			for (const client of langs) lines.push((await runClient(client, s.port, ["--remote", s.peerId, "--profile", prof, "--token", tokArg(adminToken), "--admin"])).out);
			admin.push(...lines);
			const same = lines.every((l) => l.startsWith("ok admin ") && l === admin[0]);
			cells.push({ ok: same, text: same ? "gleich" : "VERSCHIEDEN", detail: lines.join(" | ") });
			write = [...(await writeAll(s.port, s.peerId, adminToken)), ...(await writeAll(s.port, s.peerId, exactToken))];
		} finally {
			await stopChild(s.child);
		}
		const tokens = readdirSync(join(dir, "tokens"));
		// Beispiel-Token, Admin-Token und Token mit right("admin.roots.ls") usw.
		cells.push({ ok: tokens.length === 3, text: `${tokens.length} Token`, detail: tokens.join(",") });
		cells.push(checkAudit(join(dir, "audit"), langs.length));
		// Neustart: Änderungen aus node.json und access.datalog gelten weiter
		const s2 = await startServer(server, prof, 0, ["--config", join(dir, "node.json"), "--local", localAt]);
		const local: string[] = [];
		try {
			write.push((await runClient(server, s2.port, ["--remote", s2.peerId, "--profile", prof, "--token", tokArg(exactToken), "--admin-write"])).out);
			// Lokaler Transport (3b.3): ohne Token, Root hinzufügen und entfernen
			for (const client of langs) local.push((await runClient(client, s2.port, ["--local", localAt, "--remote", s2.peerId, "--profile", prof, "--root", otherRoot])).out);
		} finally {
			await stopChild(s2.child);
		}
		const saved = JSON.parse(readFileSync(join(dir, "node.json"), "utf8"));
		const access = readFileSync(join(dir, "access.datalog"), "utf8");
		const n = langs.length;
		const writeOk =
			write.slice(0, n).every((l) => l === WRITE_PREFIX) &&
			write.slice(n).every((l) => l === WRITE_EXACT) &&
			saved.limits?.admissionS === 2 &&
			saved.adminRemote === true &&
			access.includes('group_right("ops", "echo");') &&
			access.includes('group_prefix("ops", "kontakte.");');
		writeLines.push(...write);
		cells.push({ ok: writeOk, text: writeOk ? "ok" : "FEHLER", detail: `${write.join(" | ")}; node.json limits ${JSON.stringify(saved.limits)}; access.datalog ${JSON.stringify(access)}` });
		const first = locals[0] ?? local[0] ?? "";
		const localOk = local.every((l) => l === first && l.startsWith(LOCAL_PREFIX) && l.endsWith(LOCAL_SCHEMA)) && saved.roots?.length === 1;
		locals.push(...local);
		cells.push({ ok: localOk, text: localOk ? "ok" : "FEHLER", detail: `${local.join(" | ")}; node.json roots ${JSON.stringify(saved.roots)}` });
		configRows.push({ profile: prof, server, cells });
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Beendet einen Server und wartet, bis er weg ist (Dateien sind dann geschrieben). */
function stopChild(child: ChildProcess): Promise<void> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) return resolve();
		child.once("exit", () => resolve());
		child.kill();
	});
}

/** Hängt einen Block mit beliebigem Datalog an (ohne Vorprüfung, für Tokens mit v3.1). */
async function attenuateRaw(token: Uint8Array, rootId: Uint8Array, code: string): Promise<Uint8Array> {
	const b = await loadBiscuit();
	const t = b.Biscuit.fromBytes(token, b.PublicKey.fromBytes(rootIdEd25519(rootId), b.SignatureAlgorithm.Ed25519));
	const block = b.Biscuit.block_builder();
	block.addCode(code);
	return t.appendBlock(block).toBytes();
}

/**
 * Warme Verbindung mit Token: erst direkt (der Server holt das Token mit $token und
 * speichert es), dann über den Proxy. Erwartet wie ohne Token je 4 Nachrichten
 * (Handshake, $manifest, echo, echo), echo warm 26/24 und höchstens 18 Byte mehr im
 * Handshake.
 */
async function checkWarmToken(client: Lang, s: Server, token: IssuedToken): Promise<Cell> {
	const args = ["--remote", s.peerId, "--profile", s.profile, "--token", tokArg(token), "--measure"];
	const cold = await runClient(client, s.port, args);
	if (cold.code !== 0 || cold.out !== "ok token") return { ok: false, text: "FEHLER", detail: `kalt: ${cold.out}` };
	const p = await startProxy(s);
	try {
		const r = await runClient(client, p.port, args);
		await sleep(50);
		// pq: erster Kontakt über zwei Verbindungen (Abruf des statischen Schlüssels, dann
		// Aufbau), darum zwei Handshake-Nachrichten je Richtung und eine Nachricht mehr.
		const pq = s.profile === "pq";
		const h = pq ? 2 : 1;
		const hs = p.c2s.slice(0, h).reduce((x, y) => x + y, 0) + p.s2c.slice(0, h).reduce((x, y) => x + y, 0);
		const more = hs - (pq ? PQ_HANDSHAKE : CLASSIC_HANDSHAKE);
		const n = p.c2s.length;
		const ok = r.code === 0 && r.out === "ok token" && n === 3 + h && p.s2c.length === n && more <= 18 && p.c2s[n - 1] === 26 && p.s2c[n - 1] === 24;
		return { ok, text: `${hs} (+${more}) ${p.c2s[n - 1]}/${p.s2c[n - 1]}`, detail: `${r.out}; hin ${p.c2s.join(",")}; zurück ${p.s2c.join(",")}` };
	} finally {
		p.close();
	}
}

/**
 * Prüft die Dateien des Audit-Logs eines Servers nach dem Zugangs-Teil: je Client ein
 * `rejected admission` (erste Verbindung ohne Token) und ein `forbidden callback` (403),
 * alle Einträge lesbar, Peer pseudonym (16 Byte), IP nur bei `rejected`, ein log-key.
 */
function checkAudit(dir: string, clients: number): Cell {
	try {
		const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f));
		const entries = files.flatMap((f) => decodeSequence(readFileSync(join(dir, f))).map((v) => auditEntryFromValue(v)));
		if (entries.some((e) => !e)) return { ok: false, text: "FEHLER", detail: "Eintrag nicht lesbar" };
		const keys = decodeValue(readFileSync(join(dir, "keys")));
		if (!Array.isArray(keys) || keys.length !== 1) return { ok: false, text: "FEHLER", detail: "keys" };
		const count = (kind: string, detail: string) => entries.filter((e) => e!.kind === kind && e!.detail === detail).length;
		const admission = count("rejected", "admission");
		const callback = count("forbidden", "callback");
		const pseudo = new Set(entries.map((e) => e!.peer && toHex(e!.peer)));
		const ipOk = entries.every((e) => (e!.kind === "rejected" ? e!.ip === "127.0.0.1" : e!.ip === null));
		const ok = admission === clients && callback === clients && ipOk && pseudo.size === 1 && entries.every((e) => e!.peer?.length === 16);
		const detail = `${entries.length} Einträge: ${admission}× rejected admission, ${callback}× forbidden callback${ipOk ? "" : ", IP falsch"}`;
		return { ok, text: ok ? "ok" : "FEHLER", detail };
	} catch (e) {
		return { ok: false, text: "FEHLER", detail: String(e) };
	}
}

const widths = [9, 8, 8, ...checks.map((c) => Math.max(c.length, 16) + 2)];
const line = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join("");
console.log("\n" + line(["Profil", "Server", "Client", ...checks]));
for (const r of rows) console.log(line([r.profile, r.server, r.client, ...r.cells.map((c) => (c.ok ? c.text : `${c.text} ✗`))]));
console.log('\nBytes: Handshake ohne Tokens, dann echo("hi") warm hin/zurück. classic: erwartet 222 26/24 und 498 82/82.');
console.log("pq: erster Kontakt (Abruf und Aufbau) + zweiter Aufbau; erwartet 9632+4720 26/24 und 10180+4994 82/82.");
console.log(`Stream-Bytes: 100 × "hi" Server → Client, Differenz zu 0 Items; höchstens ${MAX_STREAM_MESSAGES} Nachrichten.`);
console.log("\nRohe Frames (Client TypeScript): Credit-Verletzung → 400, Abbruch → genau ein ERROR 499, dieselbe ID danach sauber.");
for (const r of raw) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}${r.cell.ok ? "ok" : "FEHLER ✗"}  ${r.cell.detail}`);
console.log("\nLast (S1, Standardgrenzen, Profil classic): 10 Handshakes/s pro IP, 16 Verbindungen pro IP.");
for (const r of raw) if (r.load) console.log(`${r.server.padEnd(8)}${r.load.ok ? "ok" : "FEHLER ✗"}  ${r.load.detail}`);
console.log("\nZugang (Token vom Admin, geschlossener Modus; pq mit Siegel): ohne Token zu, echo erlaubt, callback 403, $present.");
for (const r of accessRows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}← ${r.client.padEnd(6)}${r.cell.ok ? "ok" : `FEHLER ✗  ${r.cell.detail}`}`);
const accessFailed = accessRows.filter((r) => !r.cell.ok);
console.log("\nAudit-Log (Dateien aus dem Zugangs-Teil, gelesen mit TypeScript):");
for (const r of auditRows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}${r.cell.ok ? "ok" : "FEHLER ✗"}  ${r.cell.detail}`);
const auditFailed = auditRows.filter((r) => !r.cell.ok);
console.log("\nWiderruf (Server fragt alle 300 ms ab; pq mit Ed25519 und ML-DSA-65): echo erlaubt, Eintrag beim Client, echo 403.");
for (const r of revokeRows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}← ${r.client.padEnd(6)}${r.cell.ok ? "ok" : `FEHLER ✗  ${r.cell.detail}`}`);
const revokeFailed = revokeRows.filter((r) => !r.cell.ok);
const failed = rows.filter((r) => r.cells.some((c) => !c.ok));
const rawFailed = raw.filter((r) => !r.cell.ok || (r.load && !r.load.ok));
for (const r of failed) {
	r.cells.forEach((c, i) => {
		if (!c.ok) console.error(`${r.profile}: ${r.client} → ${r.server}, ${checks[i]}: ${c.detail}`);
	});
}
console.log(failed.length === 0 ? `\nalle ${rows.length} Kombinationen bestanden (je ${checks.length} Prüfungen)` : `\n${failed.length} Kombination(en) fehlgeschlagen`);
console.log(rawFailed.length === 0 ? `alle ${raw.length} Server bestehen die Prüfungen mit rohen Frames` : `${rawFailed.length} Server mit rohen Frames fehlgeschlagen`);
console.log(accessFailed.length === 0 ? `alle ${accessRows.length} Kombinationen bestehen die Prüfung des Zugangs` : `${accessFailed.length} Kombination(en) beim Zugang fehlgeschlagen`);
console.log(revokeFailed.length === 0 ? `alle ${revokeRows.length} Kombinationen bestehen die Prüfung des Widerrufs` : `${revokeFailed.length} Kombination(en) beim Widerruf fehlgeschlagen`);
console.log(auditFailed.length === 0 ? `alle ${auditRows.length} Server schreiben ein gültiges Audit-Log` : `${auditFailed.length} Server mit fehlerhaftem Audit-Log`);

console.log("\nAbnahme Phase 3 (beide Profile): Beispiel 8.9, Token mit != (v3.1), warme Verbindung mit Token (Handshake, echo hin/zurück):");
const acceptChecks = ["8.9", "v3.1", "warm mit Token"];
const aw = [9, 8, 8, 10, 10, 22];
const aline = (cols: string[]) => cols.map((c, i) => c.padEnd(aw[i]!)).join("");
console.log(aline(["Profil", "Server", "Client", ...acceptChecks]));
for (const r of acceptRows) console.log(aline([r.profile, r.server, r.client, ...r.cells.map((c) => (c.ok ? c.text : `${c.text} ✗`))]));
for (const r of acceptRows) for (const [i, c] of r.cells.entries()) if (!c.ok) console.log(`${r.profile}: ${r.server} ← ${r.client}, ${acceptChecks[i]}: ${c.detail}`);
const v31Details = new Set(v31Results.flatMap((r) => r.details));
const v31Ok = v31Results.length === 0 || (v31Results.every((r) => r.details.length === langs.length) && v31Details.size === 1);
console.log(`v3.1 im Audit-Log: ${v31Results.map((r) => `${r.profile} ${r.server} ${r.details.length}× ${[...new Set(r.details)].join(",")}`).join("; ")}${v31Ok ? "" : " ✗"}`);
console.log("Standardfrist ohne Token (≤ 10 s, kein Manifest):");
for (const r of closedRows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}${r.cell.ok ? "ok" : "FEHLER ✗"}  ${r.cell.detail}`);
const acceptFailed = acceptRows.filter((r) => r.cells.some((c) => !c.ok)).length + closedRows.filter((r) => !r.cell.ok).length + (v31Ok ? 0 : 1);
console.log(acceptFailed === 0 ? "Abnahme Phase 3 bestanden" : `Abnahme Phase 3: ${acceptFailed} Fehler`);

console.log("\nKnoten aus node.json (3b.0, beide Profile): je Client Beispiel 8.9 und Frist 1 s ohne Token; danach tokens/ und audit/:");
const cw = [9, 8, 14, 14, 14, 12, 10, 8, 11, 8];
console.log(["Profil", "Server", ...langs, "admin.*", "tokens/", "audit/", "schreiben", "lokal"].map((c, i) => c.padEnd(cw[i]!)).join(""));
for (const r of configRows) console.log([r.profile, r.server, ...r.cells.map((c) => (c.ok ? c.text : `${c.text} ✗`))].map((c, i) => c.padEnd(cw[i]!)).join(""));
for (const r of configRows) for (const c of r.cells) if (!c.ok) console.log(`${r.profile} ${r.server}: ${c.detail}`);
for (const [prof, l] of Object.entries(adminLines)) if (l[0]) console.log(`Admin-API ${prof} (alle Server, alle Clients): ${l[0]}`);
if (writeLines[0]) console.log(`Admin-API schreiben (3b.2, adminRemote): Präfix-Token „${WRITE_PREFIX}“, Token mit right(…) „${WRITE_EXACT}“, nach Neustart gleich`);
for (const [prof, l] of Object.entries(localLines)) if (l[0]) console.log(`Lokaler Transport ${prof} (3b.3, ohne Token) und Schemas (3b.4): „${l[0]}“ in allen Sprachen`);
const configFailed = configRows.filter((r) => r.cells.some((c) => !c.ok)).length;
console.log(configFailed === 0 ? `alle ${configRows.length} Server starten richtig aus node.json` : `${configFailed} Server mit Fehlern aus node.json`);
// Adressen finden (PLANUNG 4.5): C meldet sich bei B an (--join) und veröffentlicht seine
// gebundene Adresse (Loopback, nur im Test). A fragt B nach C: B holt C's eigenen Record
// über die Verbindung von C (ein Hop). Mit --dial-loopback wählt A die Adresse und ruft echo
// auf; ohne fällt sie als Loopback weg (SPEC 2), dann mit --connect als Multiaddr. Pro Profil
// alle 9 Paare B, C; A wechselt.
type LookupRow = { profile: Profile; b: Lang; c: Lang; a: Lang; cell: Cell };
const lookupRows: LookupRow[] = [];
for (const prof of profiles) {
	for (const [i, b] of langs.entries()) {
		for (const [j, c] of langs.entries()) {
			const a = langs[(i + j) % 3]!;
			const sb = await startServer(b, prof, 0);
			let sc: Server | undefined;
			try {
				sc = await startServer(c, prof, 0, ["--announce-self", "--join", `127.0.0.1:${sb.port}`, "--join-remote", sb.peerId], "03".repeat(32));
				const base = ["--remote", sb.peerId, "--profile", prof, "--find", sc.peerId];
				const yes = await runClient(a, sb.port, [...base, "--dial-loopback"]);
				// ohne --dial-loopback, und --connect als Multiaddr (SPEC 2)
				const no = await runClient(a, sb.port, base, 30_000, `/ip4/127.0.0.1/tcp/${sb.port}`);
				const ok = yes.code === 0 && yes.out === "ok find addrs=1 dialable=1" && no.code === 0 && no.out === "ok find addrs=1 dialable=0";
				lookupRows.push({ profile: prof, b, c, a, cell: { ok, text: ok ? "ok" : "FEHLER", detail: `${yes.out} | ${no.out}` } });
			} catch (e) {
				lookupRows.push({ profile: prof, b, c, a, cell: { ok: false, text: "FEHLER", detail: (e as Error).message } });
			} finally {
				if (sc) await stopChild(sc.child);
				await stopChild(sb.child);
			}
		}
	}
}
// mDNS (PLANUNG 4.6): unter Windows nur per Unicast auf Loopback (kein Multicast, keine
// Firewall-Abfrage); Multicast prüft interop/k8s-mdns.ts in Kubernetes. Pro Server
// einmal mit falschem appKey: keine Antwort.
type MdnsRow = { profile: Profile; server: Lang; client: Lang; cell: Cell };
const mdnsRows: MdnsRow[] = [];
for (const prof of profiles) {
	for (const server of langs) {
		const s = await startServer(server, prof, 0, ["--mdns", "127.0.0.1:0"]);
		try {
			const at = `127.0.0.1:${s.mdnsPort}`;
			for (const client of langs) {
				const r = await runClient(client, s.port, ["--profile", prof, "--mdns-find", s.peerId, "--mdns-at", at]);
				const ok = r.code === 0 && r.out === "ok mdns addrs=1";
				mdnsRows.push({ profile: prof, server, client, cell: { ok, text: ok ? "ok" : "FEHLER", detail: r.out } });
			}
			const wrong = await runClient(server, s.port, ["--profile", prof, "--app-key", "anders", "--mdns-find", s.peerId, "--mdns-at", at]);
			const ok = wrong.code === 0 && wrong.out === "ok mdns addrs=0";
			mdnsRows.push({ profile: prof, server, client: server, cell: { ok, text: ok ? "ok" : "FEHLER", detail: `falscher appKey: ${wrong.out}` } });
		} finally {
			await stopChild(s.child);
		}
	}
}

// pkarr (PLANUNG 4.7): ein Test-Relay in diesem Prozess auf 127.0.0.1 (keine öffentlichen
// Relays, keine DHT). Jeder Server veröffentlicht, jeder Client findet ihn und ruft echo
// auf; pro Server einmal ohne --dial-loopback (Loopback wird verworfen) und einmal mit
// falschem appKey (nicht zu entschlüsseln).
type PkarrRow = { profile: Profile; server: Lang; client: Lang; cell: Cell };
const pkarrRows: PkarrRow[] = [];
const relay = await servePkarrRelay({ host: "127.0.0.1", port: 0 });
const relayUrl = `http://127.0.0.1:${relay.port}`;
for (const prof of profiles) {
	for (const server of langs) {
		const s = await startServer(server, prof, 0, ["--announce-self", "--pkarr", relayUrl]);
		try {
			const base = ["--profile", prof, "--pkarr-find", s.peerId, "--pkarr-relay", relayUrl];
			for (const client of langs) {
				const r = await runClient(client, s.port, [...base, "--dial-loopback"]);
				const ok = r.code === 0 && r.out === "ok pkarr addrs=1 dialable=1";
				pkarrRows.push({ profile: prof, server, client, cell: { ok, text: ok ? "ok" : "FEHLER", detail: r.out } });
			}
			const no = await runClient(server, s.port, base);
			const wrong = await runClient(server, s.port, [...base, "--dial-loopback", "--app-key", "anders"]);
			const ok = no.code === 0 && no.out === "ok pkarr addrs=1 dialable=0" && wrong.code === 0 && wrong.out === "ok pkarr error=decrypt";
			pkarrRows.push({ profile: prof, server, client: server, cell: { ok, text: ok ? "ok" : "FEHLER", detail: `ohne Loopback / falscher appKey: ${no.out} | ${wrong.out}` } });
		} catch (e) {
			pkarrRows.push({ profile: prof, server, client: server, cell: { ok: false, text: "FEHLER", detail: (e as Error).message } });
		} finally {
			await stopChild(s.child);
		}
	}
}
await relay.close();

console.log("\nAdressen finden (4.5, $lookup über B, ein Hop): Profil, B, C, A:");
for (const r of lookupRows) console.log(`${r.profile.padEnd(9)}${r.b.padEnd(6)}${r.c.padEnd(6)}${r.a.padEnd(6)}${r.cell.ok ? "ok" : `FEHLER ✗  ${r.cell.detail}`}`);
const lookupFailed = lookupRows.filter((r) => !r.cell.ok).length;
console.log(lookupFailed === 0 ? `$lookup: alle ${lookupRows.length} Kombinationen bestanden` : `$lookup: ${lookupFailed} Fehler`);
console.log("\nmDNS (4.6, Unicast auf Loopback): Profil, Server, Client:");
for (const r of mdnsRows) if (!r.cell.ok) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(6)}${r.client.padEnd(6)}FEHLER ✗  ${r.cell.detail}`);
const mdnsFailed = mdnsRows.filter((r) => !r.cell.ok).length;
const mdnsPairs = mdnsRows.length - profiles.length * langs.length;
console.log("\npkarr (4.7, Test-Relay auf Loopback): Profil, Server, Client:");
for (const r of pkarrRows) if (!r.cell.ok) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(6)}${r.client.padEnd(6)}FEHLER ✗  ${r.cell.detail}`);
const pkarrFailed = pkarrRows.filter((r) => !r.cell.ok).length;
const pkarrPairs = pkarrRows.length - profiles.length * langs.length;
console.log(pkarrFailed === 0 ? `pkarr: alle ${pkarrRows.length} Prüfungen bestanden (${pkarrPairs} Kombinationen, ${pkarrRows.length - pkarrPairs} ohne Loopback und mit falschem appKey)` : `pkarr: ${pkarrFailed} Fehler`);
console.log(mdnsFailed === 0 ? `mDNS: alle ${mdnsRows.length} Prüfungen bestanden (${mdnsPairs} Kombinationen, ${mdnsRows.length - mdnsPairs} mit falschem appKey)` : `mDNS: ${mdnsFailed} Fehler`);
process.exit(failed.length === 0 && rawFailed.length === 0 && accessFailed.length === 0 && revokeFailed.length === 0 && auditFailed.length === 0 && acceptFailed === 0 && configFailed === 0 && lookupFailed === 0 && mdnsFailed === 0 && pkarrFailed === 0 ? 0 : 1);
