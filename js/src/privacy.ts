/**
 * Access and deletion (SPEC 13.4, PLANUNG 3b.6, RF26): `admin.privacy.export`,
 * `admin.privacy.log` and `admin.privacy.delete`. Ordinary admin methods; a node stores for a peer ID:
 * tokens in the store `tokens/` (and the same ones in the authorizer), entries in the audit log (as
 * pseudonym, 13.3), the static ML-KEM key in the cache, open connections, redemptions of
 * invitations, its address record, failed setups and, with the DHT on, its address as contact
 * there (2.4). The operator's own settings name peers too: own devices (`invites/devices`), the
 * inviting node of own tokens (`held/<ref>.from`) and node.json. The deletion keeps those and
 * counts them. A new store belongs into both methods (`privacy-stores.test.ts` reminds of it).
 *
 * Same in Go (`privacy.go`) and Rust (`privacy.rs`).
 */
import { bundleValue, storeEntries, storeRemove } from "./access.ts";
import { forgetAddressRecord, getAddressRecord } from "./addrrecord.ts";
import { addressText, addrTexts, type AdminState, ADMIN_DESCRIBE, peerValue, readConfig } from "./admin.ts";
import { auditDays, auditEntries, type AuditEntry, auditEntryValue, auditPseudonym, readAuditDay } from "./audit.ts";
import { removePeer, type TokenBundle } from "./authorizer.ts";
import { tokenHolders, tokenRevocationIds } from "./biscuit.ts";
import { equalBytes, fromHex, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { encodeValue, type Value } from "./cbor.ts";
import { keepPeer } from "./config-check.ts";
import { dhtBootstrapTarget } from "./config-dht.ts";
import { rootEntryId } from "./config.ts";
import { managerAttempts, managerForget } from "./connmgr.ts";
import { nodeDhtForget, nodeDhtPeer } from "./dht-switch.ts";
import { ipText } from "./dht-service.ts";
import { parsePeerId, peerIdEd25519 } from "./identity.ts";
import { KIND } from "./manifest.ts";
import { DEVICE_OP_LOST, type InviteDevice, loadInviteDevices } from "./invite-devices.ts";
import { forgetInviteRedemptions, inviteRedemptionsOf } from "./invites.ts";
import { parseMultiaddr, relayBase } from "./multiaddr.ts";
import { existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { heldDir, loadHeldFrom, type NodeSetup } from "./node.ts";
import { forgetStaticKey, keyCacheOf } from "./pq.ts";
import { renewalMark, ringMarks } from "./renewals.ts";
import { revokedIds } from "./revocations.ts";
import { parseRootIdText, rootIdEd25519 } from "./roots.ts";
import { callError, type ServiceMethod } from "./rpc.ts";

/** IDs of the three methods if the caller picks no others. */
export const ADMIN_PRIVACY_IDS = { export: 55, delete: 56, log: 85 } as const;
/** `admin.privacy.export` names the latest entries of the log as long as the answer has at most this many bytes; one message takes 65519 (5). */
export const PRIVACY_EXPORT_BYTES = 60_000;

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

/** Audit log entries for this peer, day by day: pseudonym with every existing log-key (13.3). */
function* logOf(n: NodeSetup, peer: Uint8Array): Generator<AuditEntry[]> {
	const log = n.rpc.audit;
	if (!log) return;
	const names = new Set(log.keys.map((k) => toHex(auditPseudonym(k.key, peer))));
	const own = (entries: AuditEntry[]) => entries.filter((e) => e.peer !== null && names.has(toHex(e.peer)));
	if (!log.dir) yield own(auditEntries(log));
	for (const day of auditDays(log)) yield own(readAuditDay(log, day));
}

/** The latest entries of this peer that fit into `room` bytes, oldest first, and how many there are. */
function latestLog(n: NodeSetup, peer: Uint8Array, room: number): { log: Value[]; total: number } {
	let latest: Array<{ value: Value; size: number }> = [];
	let bytes = 0;
	let total = 0;
	for (const entries of logOf(n, peer)) {
		total += entries.length;
		for (const e of entries) {
			const value = auditEntryValue(e);
			const size = encodeValue(value).length;
			latest.push({ value, size });
			bytes += size;
		}
		let first = 0;
		while (first < latest.length && bytes > room) bytes -= latest[first++]!.size;
		latest = latest.slice(first);
	}
	return { log: latest.map((x) => x.value), total };
}

/** Known revocations of blocks of these tokens. */
function revocationsOf(n: NodeSetup, tokens: Array<{ bundle: TokenBundle }>): number {
	const revoked = new Set((n.rpc.revocations ? revokedIds(n.rpc.revocations) : []).map(toHex));
	let count = 0;
	for (const t of tokens) {
		try {
			count += tokenRevocationIds(t.bundle.token).filter((id) => revoked.has(toHex(id))).length;
		} catch {
			// broken token: no IDs
		}
	}
	return count;
}

/** The peer in `invites/devices`: its entry as own device, and the waiting messages to it or about it. */
function devicesOf(n: NodeSetup, peer: Uint8Array): { device: InviteDevice | undefined; reports: Value[] } {
	const { devices, gone } = loadInviteDevices(dirname(n.path));
	const all = [
		...devices.flatMap((d) => d.todo.map((t) => ({ to: d.peer, about: t.peer, kind: t.op === DEVICE_OP_LOST ? "lost" : "revoke" }))),
		...gone.map((g) => ({ to: g.contact, about: g.lost, kind: "gone" })),
	];
	return { device: devices.find((d) => equalBytes(d.peer, peer)), reports: all.filter((r) => equalBytes(r.to, peer) || equalBytes(r.about, peer)) };
}

/** Every `held/<ref>.from` that names the peer, ascending by token-ref. */
function fromOf(n: NodeSetup, peer: Uint8Array): Value[] {
	const dir = heldDir(n.path);
	const names = existsSync(dir) ? readdirSync(dir).filter((f) => /^[0-9a-f]{32}\.from$/.test(f)) : [];
	return names.sort().flatMap((name) => {
		const ref = fromHex(name.slice(0, 32));
		const f = loadHeldFrom(dir, ref);
		const devices = f?.devices ?? [];
		const lost = f?.lost ?? [];
		if (!f || ![f.peer, ...devices, ...lost, ...(f.inviter ? [f.inviter] : [])].some((p) => equalBytes(p, peer))) return [];
		return [{ ref, peer: f.peer, time: f.at, devices, lost, key: f.key === true, ...(f.inviter ? { inviter: f.inviter } : {}), ...(f.back ? { back: f.back } : {}) }];
	});
}

/**
 * The entries of node.json that name the peer, with their path as in 11.4: names and tickets,
 * kept peers, relays, start contacts, and roots with its key or the invitation root of its
 * entry as own device.
 */
function configOf(n: NodeSetup, peer: Uint8Array, device: InviteDevice | undefined): Value[] {
	const c = readConfig(n.path);
	const out: Value[] = [];
	const add = (path: string, value: string, id: Uint8Array | undefined) => {
		if (id && equalBytes(id, peer)) out.push({ path, value });
	};
	const root = (path: string, value: string) => {
		const id = parseRootIdText(value);
		if (equalBytes(rootIdEd25519(id), peerIdEd25519(peer)) || (device && equalBytes(id, device.rootId))) out.push({ path, value });
	};
	c.roots.forEach((r, i) => root(`roots[${i}]`, rootEntryId(r)));
	c.trustGroupsFrom?.forEach((r, i) => root(`trustGroupsFrom[${i}]`, r));
	for (const name of Object.keys(c.peers).sort()) add(`peers.${name}`, c.peers[name]!, keepPeer(c.peers[name]!));
	if (c.connect) c.connect.keep.forEach((s, i) => add(`connect.keep[${i}]`, s, keepPeer(s)));
	c.relay.use.forEach((s, i) => add(`relay.use[${i}]`, s, relayBase(parseMultiaddr(s))?.relay));
	c.dht.bootstrap.forEach((s, i) => add(`dht.bootstrap[${i}]`, s, dhtBootstrapTarget(parseMultiaddr(s)).peerId));
	return out;
}

/**
 * The peer in the renewals of the `appKey` (2.6): excluded or taken back since when, since when it
 * waits to be excluded (`renewals.todo`), and the times of those it signed and of those that count on its word,
 * with these also the times of the exclusions of which nothing else is left.
 */
function renewalsOf(n: NodeSetup, peer: Uint8Array): Value[] {
	const who = renewalMark(peer);
	const mark = ringMarks(n.keys.ring).find((m) => equalBytes(m.who, who));
	const left = n.keys.ring.left.filter((l) => equalBytes(l.by, who)).flatMap((l) => l.marks.map((m) => m.at));
	const signed = n.keys.ring.renewals.filter((x) => equalBytes(x.renewal.signer, peer)).map((x) => x.renewal.at);
	const passed = [...new Set([...n.keys.ring.renewals.filter((x) => x.by.some((p) => equalBytes(p, who))).map((x) => x.renewal.at), ...left])].sort((a, b) => b - a);
	const todo = n.keyTodo.peers.find((x) => equalBytes(x.peer, peer));
	const waiting = todo && todo.state !== "done" ? todo.since : null;
	return mark || todo || signed.length > 0 || passed.length > 0 ? [{ out: mark?.out ?? null, time: mark?.at ?? null, waiting, signed, passed }] : [];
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
 * Access: `{peer-id, tokens: [* token-bundle], log: [* audit-entry], log-total,
 * connections: [* peer-info], keys: [* bstr], invites: [* {id, label, time, until}],
 * devices: [? {root, lost}], reports: [* {to, about, kind}], from: [* {ref, peer, time, devices,
 * lost, key}], config: [* {path, value}], records: [? {addresses, time, until}], attempts: [? {dial,
 * punch, addresses}], renewals: [? {out, time, waiting, signed, passed}], revocations, ? dht: [? {address, seen}], ? dht-verify: [? {until, failed}]}`
 * (Appendix C, `privacy-export`; invites since PLANUNG EL19, devices to revocations and dht-verify
 * since RF26). `log` holds the latest entries that fit (`PRIVACY_EXPORT_BYTES`), `log-total` their
 * number in the log; `admin.privacy.log` sends them all.
 */
export function privacyExport(n: NodeSetup, s: AdminState, peer: Uint8Array): Value {
	const ek = keyCacheOf(n.handshake).keys.get(toHex(peer))?.ek;
	const { contact, checks } = s.dht ? nodeDhtPeer(s.dht, peer) : {};
	const dhtText = (c: { ip: Uint8Array; port: number }) => addressText(ipText(c.ip), c.port);
	const tokens = tokensOf(n, peer);
	const { device, reports } = devicesOf(n, peer);
	const record = getAddressRecord(n.lookup.book, peer, Date.now())?.record;
	const tried = s.manager && managerAttempts(s.manager, peer);
	const out: { [key: string]: Value } = {
		"peer-id": peer,
		tokens: tokens.map((e) => bundleValue(e.bundle)),
		log: [],
		"log-total": 0,
		connections: [...s.conns.values()].filter((r) => equalBytes(r.peer, peer)).map((r) => peerValue(r)),
		keys: ek ? [ek.slice()] : [],
		invites: inviteRedemptionsOf(dirname(n.path), peer),
		devices: device ? [{ root: device.rootId, lost: device.lost }] : [],
		reports,
		from: fromOf(n, peer),
		config: configOf(n, peer, device),
		records: record ? [{ addresses: addrTexts(record.addrs), time: record.seq, until: record.seq + record.ttl * 1000 }] : [],
		attempts: tried ? [{ dial: tried.dial, punch: tried.punch, addresses: addrTexts(tried.addrs) }] : [],
		renewals: renewalsOf(n, peer),
		revocations: revocationsOf(n, tokens),
		...(s.dht && {
			dht: contact ? [{ address: dhtText(contact), seen: contact.seen }] : [],
			"dht-verify": checks ? [{ until: checks.until, failed: checks.failed.map(dhtText).sort() }] : [],
		}),
	};
	// the length of the list and the number take up to 12 bytes more than now
	const { log, total } = latestLog(n, peer, PRIVACY_EXPORT_BYTES - encodeValue(out).length - 12);
	return { ...out, log, "log-total": total };
}

/**
 * Deletion: tokens (store and authorizer), the static key, the peer's redemptions of
 * invitations (after revoking their tokens, EL19), its address record, its failed setups and its
 * contact in the DHT with its checks there go immediately. Until the end of their retention period (13.3) the audit
 * log entries and the revocations concerning the peer's tokens remain; open connections stay
 * open, but without tokens. Own devices, waiting messages, `.from` of own tokens, the renewals of
 * the `appKey` and node.json stay too and are only counted: the protection against lost devices and
 * excluded peers and the operator's settings depend on them (RF26). The own address record stays as well, `$lookup` answers with it.
 * `{deleted: {tokens, keys, invites, records, attempts, ? dht}, retained: {log, log-until,
 * revocations, connections, devices, reports, from, config, renewals}}`.
 */
export async function privacyDelete(n: NodeSetup, s: AdminState, peer: Uint8Array): Promise<Value> {
	// what stays, before anything goes: an unreadable node.json fails here
	const { device, reports } = devicesOf(n, peer);
	const config = configOf(n, peer, device);
	// then the redemptions, so the revocations of their tokens count below
	const [invites] = await forgetInviteRedemptions(n, peer);
	const tokens = tokensOf(n, peer);
	const revocations = revocationsOf(n, tokens);
	let deleted = 0;
	for (const t of tokens) if (n.rpc.access && storeRemove(n.rpc.access.store, t.ref)) deleted++;
	removePeer(n.authorizer, peer);
	const key = forgetStaticKey(keyCacheOf(n.handshake), peer) ? 1 : 0;
	const records = !equalBytes(peer, n.identity.peerId) && forgetAddressRecord(n.lookup.book, peer) ? 1 : 0;
	const attempts = s.manager && managerForget(s.manager, peer) ? 1 : 0;
	let log = 0;
	let last = -1;
	for (const entries of logOf(n, peer)) {
		log += entries.length;
		last = entries.reduce((m, e) => Math.max(m, e.time), last);
	}
	return {
		deleted: { tokens: deleted, keys: key, invites, records, attempts, ...(s.dht ? { dht: nodeDhtForget(s.dht, peer) ? 1 : 0 } : {}) },
		retained: {
			log,
			"log-until": last < 0 ? null : last + n.rpc.audit!.periods.keepMs,
			revocations,
			connections: [...s.conns.values()].filter((r) => equalBytes(r.peer, peer)).length,
			devices: device ? 1 : 0,
			reports: reports.length,
			from: fromOf(n, peer).length,
			config: config.length,
			renewals: renewalsOf(n, peer).length,
		},
	};
}

/** The three methods for a node from node.json. */
export function adminPrivacyMethods(n: NodeSetup, s: AdminState, ids: { export: number; delete: number; log: number } = ADMIN_PRIVACY_IDS): ServiceMethod[] {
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
		{
			name: "admin.privacy.log",
			describe: ADMIN_DESCRIBE["admin.privacy.log"]!,
			id: ids.log,
			kind: KIND.output,
			stream: async (c, _in, out) => {
				let count = 0;
				for (const entries of logOf(n, peerArg(c.args))) {
					for (const e of entries) await out(auditEntryValue(e));
					count += entries.length;
				}
				return count;
			},
		},
	];
}
