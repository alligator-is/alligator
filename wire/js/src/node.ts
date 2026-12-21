/**
 * Knoten aus `node.json` (PLANUNG 3b.0, SPEC 11.4): Aus einer geprüften Konfiguration
 * entstehen Identität, Handshake, Grenzen und die Aufrufschicht mit Zugang, Widerrufen und
 * Audit-Log. Die Speicher liegen neben `node.json`: `tokens/`, `revocations/`, `audit/` und
 * `held/` (eigene Tokens des Knotens als Holder, 11.1 `admin.tokens.*`).
 *
 * Gleich in Go (`NodeFromConfig`) und Rust (`node_from_config`).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleFromValue, bundleValue, createAccess, createTokenStore } from "./access.ts";
import { createAuditLog, startAuditTimer } from "./audit.ts";
import { addOwnRoot, type Authorizer, createAuthorizer, revoke, rootPqKeyOf, setRootPqKey, tokenRef, type TokenBundle } from "./authorizer.ts";
import { fromHex, toHex } from "./bytes.ts";
import { decodeValue, encodeValue } from "./cbor.ts";
import { type AccessFact, listenHostPort, type LoadedNode } from "./config.ts";
import { createIdentity, type Identity } from "./identity.ts";
import type { Limits } from "./limits.ts";
import { SUPPORTED_METADATA_LEVEL } from "./hello.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createRevocationStore, loadRootPqKeys, revokedIds } from "./revocations.ts";
import type { RpcConfig } from "./rpc.ts";
import { createAddressBook } from "./addrrecord.ts";
import { createLookup, publishableAddrs, type Lookup } from "./lookup.ts";
import { parseMultiaddr } from "./multiaddr.ts";

/** Alles, was `serveNode` und `listen` für einen Knoten aus `node.json` brauchen. */
export type NodeSetup = {
	identity: Identity;
	handshake: HandshakeConfig;
	/** Grenzen für den Listener (9.2). */
	limits: Limits;
	/** Aufrufschicht: Zugang, Widerrufe, Audit-Log und Grenzen pro Verbindung. */
	rpc: RpcConfig;
	/** Adressen aus `listen` als Host und Port. */
	listen: Array<{ host: string; port: number }>;
	/** Root-IDs: die aus `roots` und der eigene Root (8.1). */
	roots: Uint8Array[];
	/** Für die Admin-API (11.1): Pfad von node.json, Authorizer, lokale Gruppenrechte. */
	path: string;
	authorizer: Authorizer;
	access: AccessFact[];
	/** Eigene Tokens als Holder (`held/`); dieselbe Liste wie `rpc.tokens`. */
	held: TokenBundle[];
	/** Eigener Record und Record-Speicher für `$lookup` (SPEC 2, 7.1); derselbe wie `rpc.lookup`. */
	lookup: Lookup;
};

/** Ordner der eigenen Tokens neben node.json. */
export function heldDir(path: string): string {
	return join(dirname(path), "held");
}

/** Liest `held/`: eine Datei pro Token, Name = token-ref (hex), Inhalt wie in `tokens/`. */
export function loadHeld(dir: string): TokenBundle[] {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const out: TokenBundle[] = [];
	for (const f of readdirSync(dir).sort()) {
		if (!/^[0-9a-f]{32}$/.test(f)) continue;
		try {
			const b = bundleFromValue(decodeValue(readFileSync(join(dir, f))));
			if (b && toHex(tokenRef(b.token)) === f) out.push(b);
		} catch {
			// kaputt: überspringen
		}
	}
	return out;
}

export function saveHeld(dir: string, b: TokenBundle): void {
	const file = join(dir, toHex(tokenRef(b.token)));
	writeFileSync(file + ".tmp", encodeValue(bundleValue(b)), { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

export function removeHeld(dir: string, ref: Uint8Array): void {
	rmSync(join(dir, toHex(ref)), { force: true });
}

/**
 * Baut einen Knoten aus `node.json`. Der eigene Schlüssel ist immer Root (8.1); bekannte
 * Widerrufe aus `revocations/` gehen vor dem ersten Aufruf in den Authorizer.
 */
export async function nodeFromConfig(n: LoadedNode): Promise<NodeSetup> {
	const c = n.config;
	const l = c.limits;
	const dir = dirname(n.path);
	if (c.metadata > SUPPORTED_METADATA_LEVEL) throw new Error(`metadata ${c.metadata}: diese Stufe ist noch nicht umgesetzt (SPEC 5.3)`);
	const identity = createIdentity(n.seed, c.profile);
	const authorizer = await createAuthorizer({
		profile: c.profile,
		node: identity.peerId,
		roots: n.roots,
		access: n.access,
		adminRemote: c.adminRemote,
		limits: { facts: l.datalogFacts, iterations: l.datalogIterations, timeMs: l.datalogTimeMs, tokenSize: l.tokenSize, tokenBlocks: l.tokenBlocks, tokensPerPeer: l.tokensPerPeer },
	});
	const own = addOwnRoot(authorizer, n.seed);
	const roots = [...n.roots, own];
	// ML-DSA-Schlüssel aus roots/<root-id>.pq (11.4), bevor der Speicher die Widerrufe prüft:
	// sonst fielen gespeicherte pq-Widerrufe beim Start weg.
	const keysDir = join(dir, "roots");
	for (const [id, k] of loadRootPqKeys(keysDir, n.roots)) setRootPqKey(authorizer, fromHex(id), k);
	// Der Speicher lädt nur Dateien bekannter Roots, darum erst nach dem eigenen Root.
	const store = createRevocationStore(
		roots.map((rootId) => ({ rootId, rootPqKey: rootPqKeyOf(authorizer, rootId) })),
		{ dir: join(dir, "revocations") },
	);
	store.keysDir = keysDir;
	revoke(authorizer, revokedIds(store));
	const held = loadHeld(heldDir(n.path));
	const access = createAccess(authorizer, { mode: c.mode, store: createTokenStore(join(dir, "tokens")), admissionMs: l.admissionS * 1000 });
	const audit = createAuditLog({ dir: join(dir, "audit") });
	startAuditTimer(audit); // Fristen auch ohne neue Einträge täglich (14.3)
	// Eigener Record: Adressen aus announce, sonst die öffentlichen aus listen (SPEC 2, 11.4)
	const announce = c.announce ? c.announce.map(parseMultiaddr) : publishableAddrs(c.listen.map(parseMultiaddr));
	const lookup = createLookup(identity, createAddressBook(), announce);
	return {
		identity,
		handshake: { profile: c.profile, appKey: c.appKey, seed: n.seed },
		limits: { total: l.connections, perPeer: l.connectionsPerPeer, perIp: l.connectionsPerIp, handshakes: l.handshakes, handshakeRate: l.handshakeRate },
		rpc: {
			access,
			revocations: store,
			audit,
			lookup,
			maxInbound: l.inboundCalls,
			maxBufferedBytes: l.bufferedBytes,
			idleTimeoutMs: l.idleTimeoutS * 1000,
			tokens: held,
		},
		listen: c.listen.map(listenHostPort),
		roots,
		path: n.path,
		authorizer,
		access: [...n.access],
		held,
		lookup,
	};
}
