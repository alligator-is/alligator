/**
 * Lokaler Transport (SPEC 11.1, 8.10, PLANUNG 3b.3): Named Pipe unter Windows, Unix-Socket
 * sonst. Darüber läuft derselbe Handshake wie über TCP, damit der Client weiß, dass er mit
 * dem richtigen Knoten spricht (wer die Pipe zuerst belegt, kennt den Seed nicht). Jede
 * Verbindung über diesen Transport gilt als zugelassen und ohne Token berechtigt: Die
 * Aufrufschicht läuft ohne Zugang (`access`). Wer zugreifen darf, regelt das
 * Betriebssystem: Unix-Socket mit 0600, Named Pipe nur für den Ersteller (Node.js kann die
 * Zugriffsliste nicht setzen; die Standardliste gibt anderen Benutzern nur Lesen, und der
 * Knoten sendet nichts, bevor der Client geschrieben hat).
 */
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { connect as netConnect, type Server } from "node:net";
import { isAbsolute, join } from "node:path";
import { peerIdText, type PeerId } from "./identity.ts";
import { serveNode, type NodeConfig } from "./limits.ts";
import type { Service } from "./rpc.ts";

/** Präfix der Named Pipes unter Windows. */
export const LOCAL_PIPE_PREFIX = "\\\\.\\pipe\\alligator-wire-";

/**
 * Standardadresse des lokalen Transports: unter Windows `\\.\pipe\alligator-wire-<peer-id>`,
 * sonst `node.sock` im Ordner von node.json.
 */
export function localPath(peerId: PeerId, dir: string): string {
	return process.platform === "win32" ? LOCAL_PIPE_PREFIX + peerIdText(peerId) : join(dir, "node.sock");
}

/** Präfix jeder Named Pipe unter Windows. */
const PIPE_ROOT = "\\\\.\\pipe\\";

/**
 * Adresse des lokalen Transports nach `local` in node.json (11.4): `null` = Standardadresse,
 * `false` = abgeschaltet (`undefined`), sonst der Pfad, relativ zum Ordner von node.json.
 * Unter Windows muss er eine Named Pipe sein.
 */
export function configLocalPath(local: string | false | null, peerId: PeerId, dir: string): string | undefined {
	if (local === false) return undefined;
	if (local === null) return localPath(peerId, dir);
	if (process.platform === "win32") {
		if (!local.toLowerCase().startsWith(PIPE_ROOT)) throw new Error(`local: unter Windows eine Named Pipe (${PIPE_ROOT}…), nicht ${local}`);
		return local;
	}
	return isAbsolute(local) ? local : join(dir, local);
}

/** Lebt hinter dem Unix-Socket noch ein Knoten? Sonst ist die Datei ein Rest. */
function socketAlive(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const s = netConnect({ path });
		s.once("connect", () => {
			s.destroy();
			resolve(true);
		});
		s.once("error", () => resolve(false));
	});
}

/**
 * Lauscht auf dem lokalen Transport. Wie `serveNode`, aber ohne Zugang: jeder Aufruf ist
 * erlaubt. Ist die Adresse belegt (ein anderer Knoten oder ein fremder Prozess), scheitert
 * der Start.
 */
export async function serveLocal(service: Service, cfg: NodeConfig, path: string): Promise<Server> {
	if (process.platform !== "win32" && existsSync(path) && !(await socketAlive(path))) unlinkSync(path);
	const server = serveNode(service, { ...cfg, rpc: { ...cfg.rpc, access: undefined } });
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ path, readableAll: false, writableAll: false }, () => {
			server.off("error", reject);
			resolve();
		});
	});
	if (process.platform !== "win32") chmodSync(path, 0o600);
	return server;
}
