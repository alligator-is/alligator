/**
 * Access and deletion (SPEC 14.4, PLANUNG 3b.6): `admin.privacy.export` and
 * `admin.privacy.delete`. Ordinary admin methods; a node stores for a peer ID:
 * tokens in the store `tokens/` (and the same ones in the authorizer), entries in the audit log (as
 * pseudonym, 14.3), the static ML-KEM key in the cache, open connections and, with the DHT on,
 * its address as contact there (2.4).
 *
 * Same in Go (`privacy.go`) and Rust (`privacy.rs`).
 */
import { bundleValue, storeEntries, storeRemove } from "./access.ts";
import { addressText, type AdminState, ADMIN_DESCRIBE, peerValue } from "./admin.ts";
import { AUDIT_KEEP_MS, type AuditEntry, auditEntryValue, auditPseudonym, readAudit } from "./audit.ts";
import { removePeer, type TokenBundle } from "./authorizer.ts";
import { tokenHolders, tokenRevocationIds } from "./biscuit.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { dhtForgetPeer, dhtKnownPeer } from "./dht-run.ts";
import { ipText } from "./dht-service.ts";
import { parsePeerId } from "./identity.ts";
import { forgetInviteRedemptions, inviteRedemptionsOf } from "./invites.ts";
import { dirname } from "node:path";
import type { NodeSetup } from "./node.ts";
import { forgetStaticKey, keyCacheOf } from "./pq.ts";
import { revokedIds } from "./revocations.ts";
import { callError, type ServiceMethod } from "./rpc.ts";

/** IDs of the two methods if the caller picks no others (after 40–54). */
export const ADMIN_PRIVACY_IDS = { export: 55, delete: 56 } as const;

function holds(b: TokenBundle, peer: Uint8Array): boolean {
	try {
		return tokenHolders(b.token).some((h) => equalBytes(h, peer));
	} catch {
		return false;
	}
}

/** Tokens in the store whose holder is the peer, ascending by token-ref. */
function tokensOf(n: NodeSetup, peer: Uint8Array): Array<{ ref: Uint8Array; bundle: TokenBundle }> {
	const store = n.rpc.access?.store;
	if (!store) return [];
	return storeEntries(store)
		.filter((e) => holds(e.bundle, peer))
		.sort((a, b) => (toHex(a.ref) < toHex(b.ref) ? -1 : 1));
}

/** Audit log entries for this peer: pseudonym with every existing log-key (14.3). */
function logOf(n: NodeSetup, peer: Uint8Array): AuditEntry[] {
	const log = n.rpc.audit;
	if (!log) return [];
	const names = log.keys.map((k) => toHex(auditPseudonym(k.key, peer)));
	return readAudit(log, 0).filter((e) => e.peer !== null && names.includes(toHex(e.peer)));
}

function peerArg(args: Value[]): Uint8Array {
	const p = args[0];
	if (!(p instanceof Uint8Array)) throw callError(CODE.badRequest, "peer-id must be bstr");
	try {
		parsePeerId(p);
	} catch {
		throw callError(CODE.badRequest, "not a valid peer ID");
	}
	return p;
}

/**
 * Access: `{peer-id, tokens: [* token-bundle], log: [* audit-entry],
 * connections: [* peer-info], keys: [* bstr], invites: [* {id, label, time, until, sas}],
 * ? dht: [? {address, seen}]}` (Appendix C, `privacy-export`; invites since PLANUNG EL19).
 */
export function privacyExport(n: NodeSetup, s: AdminState, peer: Uint8Array): Value {
	const ek = keyCacheOf(n.handshake).keys.get(toHex(peer))?.ek;
	const contact = s.dht && dhtKnownPeer(s.dht, peer);
	return {
		"peer-id": peer,
		tokens: tokensOf(n, peer).map((e) => bundleValue(e.bundle)),
		log: logOf(n, peer).map(auditEntryValue),
		connections: [...s.conns.values()].filter((r) => equalBytes(r.peer, peer)).map((r) => peerValue(r)),
		keys: ek ? [ek.slice()] : [],
		invites: inviteRedemptionsOf(dirname(n.path), peer),
		...(s.dht ? { dht: contact ? [{ address: addressText(ipText(contact.ip), contact.port), seen: contact.seen }] : [] } : {}),
	};
}

/**
 * Deletion: tokens (store and authorizer), the static key, the peer's redemptions of
 * invitations (after revoking their tokens, EL19) and its contact in the DHT go immediately.
 * Until the end of their retention period (14.3) the audit log entries and the revocations
 * concerning the peer's tokens remain; open connections stay open, but without tokens.
 * `{deleted: {tokens, keys, invites, ? dht}, retained: {log, log-until, revocations, connections}}`.
 */
export function privacyDelete(n: NodeSetup, s: AdminState, peer: Uint8Array): Value {
	// first, so the revocations of their tokens count below
	const [invites] = forgetInviteRedemptions(n, peer);
	const tokens = tokensOf(n, peer);
	const revoked = new Set((n.rpc.revocations ? revokedIds(n.rpc.revocations) : []).map(toHex));
	let revocations = 0;
	for (const t of tokens) {
		try {
			revocations += tokenRevocationIds(t.bundle.token).filter((id) => revoked.has(toHex(id))).length;
		} catch {
			// broken token: no IDs
		}
	}
	let deleted = 0;
	for (const t of tokens) if (n.rpc.access && storeRemove(n.rpc.access.store, t.ref)) deleted++;
	removePeer(n.authorizer, peer);
	const key = forgetStaticKey(keyCacheOf(n.handshake), peer) ? 1 : 0;
	const log = logOf(n, peer);
	const last = log.reduce((m, e) => Math.max(m, e.time), -1);
	return {
		deleted: { tokens: deleted, keys: key, invites, ...(s.dht ? { dht: dhtForgetPeer(s.dht, peer) ? 1 : 0 } : {}) },
		retained: {
			log: log.length,
			"log-until": last < 0 ? null : last + AUDIT_KEEP_MS,
			revocations,
			connections: [...s.conns.values()].filter((r) => equalBytes(r.peer, peer)).length,
		},
	};
}

/** The two methods for a node from node.json. */
export function adminPrivacyMethods(n: NodeSetup, s: AdminState, ids: { export: number; delete: number } = ADMIN_PRIVACY_IDS): ServiceMethod[] {
	return [
		{
			name: "admin.privacy.export",
			describe: ADMIN_DESCRIBE["admin.privacy.export"]!,
			id: ids.export,
			handler: (c) => privacyExport(n, s, peerArg(c.args)),
		},
		{
			name: "admin.privacy.delete",
			describe: ADMIN_DESCRIBE["admin.privacy.delete"]!,
			id: ids.delete,
			handler: (c) => privacyDelete(n, s, peerArg(c.args)),
		},
	];
}
