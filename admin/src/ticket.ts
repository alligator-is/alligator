/**
 * Tickets (SPEC 2, Schritt 4.4): `ticket create` aus node.json, `ticket show` mit Prüfung,
 * beide auf Wunsch als QR-Code im Terminal. Ein Ticket enthält nur Öffentliches (Peer-ID,
 * Adressen, im Profil pq optional den statischen ML-KEM-Schlüssel).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createIdentity, isWireError, loadNodeConfig, multiaddrComponents, multiaddrText, parseMultiaddr, parseTicket, peerIdProfile, peerIdText, type Ticket, ticketText } from "@alligator/wire";
import { type Args, many, one } from "./args.ts";
import type { Io } from "./cli.ts";
import { qrEncode, qrTerminal } from "./qr.ts";

/** Ab dieser Version wird ein QR-Code für Kameras im Terminal unhandlich. */
const QR_LARGE = 15;

/** Listen-Adressen auf 0.0.0.0 oder :: taugen nicht für andere. */
function unspecified(ma: Uint8Array): boolean {
	const [first] = multiaddrComponents(ma);
	return !!first && (first.name === "ip4" || first.name === "ip6") && first.value.every((b) => b === 0);
}

function printQr(text: string, a: Args, io: Io): void {
	const q = qrEncode(text.toUpperCase(), "M");
	io.out(qrTerminal(q, !a.flags.has("light")));
	io.err(`QR-Code: Version ${q.version} (${q.size}×${q.size} Module), Fehlerkorrektur M, Alphanumerik-Modus`);
	if (q.version > QR_LARGE) io.err("Hinweis: groß für eine Kamera im Terminal; ohne --static-ek und mit weniger Adressen wird er kleiner");
}

async function ticketCreate(a: Args, io: Io): Promise<void> {
	const path = resolve(io.cwd, a.positional[0] ?? "node.json");
	let node;
	try {
		node = await loadNodeConfig(path);
	} catch (e) {
		if (isWireError(e, "config")) throw new Error((e as Error).message);
		throw e;
	}
	const id = createIdentity(node.seed, node.config.profile);
	const given = many(a, "addr");
	let addrs: Uint8Array[];
	if (given.length) {
		addrs = given.map((s) => {
			try {
				return parseMultiaddr(s);
			} catch {
				throw new Error(`keine gültige Multiaddr: ${s}`);
			}
		});
	} else {
		const listen = node.config.listen.map((s) => parseMultiaddr(s));
		addrs = listen.filter((m) => !unspecified(m));
		if (listen.length && !addrs.length) throw new Error("die Listen-Adressen sind unspezifisch (0.0.0.0 bzw. ::): --addr /ip4/<öffentliche-ip>/tcp/<port> angeben");
		if (!listen.length) io.err("Hinweis: keine Adresse; das Ticket enthält nur die Peer-ID (genügt, wenn der Peer über Discovery auffindbar ist)");
	}
	const t: Ticket = { peerId: id.peerId, addrs };
	if (a.flags.has("static-ek")) {
		if (!id.mlkem) throw new Error("--static-ek gibt es nur im Profil pq");
		t.staticEk = id.mlkem.publicKey;
	}
	const text = ticketText(t);
	const out = one(a, "out");
	if (out) {
		writeFileSync(resolve(io.cwd, out), text + "\n");
		io.err(`geschrieben: ${out}`);
	} else io.out(text);
	if (a.flags.has("qr")) printQr(text, a, io);
}

async function ticketShow(a: Args, io: Io): Promise<void> {
	const arg = a.positional[0];
	if (!arg) throw new Error("Ticket oder Datei angeben");
	const p = resolve(io.cwd, arg);
	const text = existsSync(p) ? readFileSync(p, "utf8") : arg;
	let t: Ticket;
	try {
		t = parseTicket(text);
	} catch {
		throw new Error("Ticket ungültig");
	}
	const canonical = ticketText(t);
	io.out(`ticket ok: profil=${peerIdProfile(t.peerId)} adressen=${t.addrs.length} static-ek=${t.staticEk ? "ja" : "nein"} zeichen=${canonical.length}`);
	io.out(`peer-id  ${peerIdText(t.peerId)}`);
	for (const m of t.addrs) io.out(`adresse  ${multiaddrText(m)}`);
	if (a.flags.has("qr")) printQr(canonical, a, io);
}

export const TICKET_COMMANDS: Record<string, (a: Args, io: Io) => Promise<void>> = {
	"ticket create": ticketCreate,
	"ticket show": ticketShow,
};
