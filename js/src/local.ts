/**
 * Local transport (SPEC 11.1, 8.10, PLANUNG 3b.3): named pipe on Windows, Unix socket
 * otherwise. It runs the same handshake as TCP, so the client knows that it is talking to
 * the right node (whoever grabs the pipe first does not know the seed). Every
 * connection over this transport counts as admitted and authorized without a token: the
 * call layer runs without access control (`access`). Who may connect is controlled by the
 * operating system: Unix socket with 0600, named pipe only for the creator (Node.js cannot set
 * the access list; the default list gives other users read-only access, and the
 * node sends nothing before the client has written. It cannot refuse clients from another
 * computer either: Windows asks them for the account of this user or of an administrator, 11.1).
 */
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { connect as netConnect, type Server } from "node:net";
import { isAbsolute, join } from "node:path";
import { peerIdText, type PeerId } from "./identity.ts";
import { serveNode, type NodeConfig } from "./limits.ts";
import { isPipePath } from "./multiaddr.ts";
import type { Service } from "./rpc.ts";

/** Prefix of the named pipes on Windows. */
export const LOCAL_PIPE_PREFIX = "\\\\.\\pipe\\alligator-";

/**
 * Default address of the local transport: on Windows `\\.\pipe\alligator-<peer-id>`,
 * otherwise `node.sock` in the folder of node.json.
 */
export function localPath(peerId: PeerId, dir: string): string {
	return process.platform === "win32" ? LOCAL_PIPE_PREFIX + peerIdText(peerId) : join(dir, "node.sock");
}

/** Prefix of every named pipe on Windows. */
const PIPE_ROOT = "\\\\.\\pipe\\";

/** How many bytes the path of a Unix socket may have; 0 = no limit (named pipes on Windows). */
export function socketPathMax(platform: string): number {
	if (platform === "win32") return 0;
	return platform === "linux" ? 107 : 103; // 103: macOS, BSD
}

/**
 * Why listening on the local transport failed; a taken address and a path that is too long in
 * plain words (11.1).
 */
export function localFault(path: string, e: Error & { code?: string }): Error {
	const max = socketPathMax(process.platform);
	const length = Buffer.byteLength(path);
	let why = e.message;
	if (e.code === "EADDRINUSE") why = 'already in use. Is this node already running? A second process with the same key needs its own folder and "local": false';
	else if (max > 0 && length > max) why = `the path is too long (${length} characters, at most ${max} here). Set "local" in node.json to a shorter path`;
	return new Error(`local transport ${path}: ${why}`);
}

/**
 * Address of the local transport per `local` in node.json (11.4): `null` = default address,
 * `false` = disabled (`undefined`), otherwise the path, relative to the folder of node.json.
 * On Windows it must be a named pipe.
 */
export function configLocalPath(local: string | false | null, peerId: PeerId, dir: string): string | undefined {
	if (local === false) return undefined;
	if (local === null) return localPath(peerId, dir);
	if (process.platform === "win32") {
		if (!isPipePath(local)) throw new Error(`local: on Windows a named pipe (${PIPE_ROOT}…), not ${local}`);
		return local;
	}
	return isAbsolute(local) ? local : join(dir, local);
}

/** Is a node still alive behind the Unix socket? Otherwise the file is a leftover. */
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
 * Removes a socket nobody listens on any more. Anything else at this path stays (11.1): a mistyped
 * `local` in node.json must not cost a file.
 */
async function removeLeftover(path: string): Promise<void> {
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (st === undefined) return;
	if (!st.isSocket()) throw new Error(`local transport ${path}: there is a file that is not a socket. Set "local" in node.json to another path`);
	if (!(await socketAlive(path))) unlinkSync(path);
}

/**
 * `listen` with a umask that gives others nothing: between the bind and the chmod nobody else can
 * connect. Node.js binds inside `listen`, so no other code runs meanwhile; a worker may not set it.
 */
function listenPrivate(listen: () => void): void {
	let old: number | undefined;
	try {
		old = process.umask(0o077);
	} catch {
		// worker thread: the chmod after it has to do
	}
	try {
		listen();
	} finally {
		if (old !== undefined) process.umask(old);
	}
}

/**
 * Listens on the local transport. Like `serveNode`, but without access control: every call is
 * allowed. If the address is taken (another node or a foreign process), the start
 * fails.
 */
export async function serveLocal(service: Service, cfg: NodeConfig, path: string): Promise<Server> {
	if (process.platform !== "win32") await removeLeftover(path);
	const server = serveNode(service, { ...cfg, rpc: { ...cfg.rpc, access: undefined } });
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		listenPrivate(() => server.listen({ path, readableAll: false, writableAll: false }, () => {
			server.off("error", reject);
			resolve();
		}));
	});
	if (process.platform !== "win32") chmodSync(path, 0o600);
	return server;
}
