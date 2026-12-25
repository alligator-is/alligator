/**
 * Generates vectors/audit.json (SPEC 9.3, 13.3; PLANUNG 3.6): pseudonyms with a fixed
 * log key, forms and truncation of IP addresses, encoding of entries and sequences with
 * rate limit, limit per day and retention periods (PLANUNG LF1, LF5).
 *
 *   node examples/audit-vectors.ts ../spec/vectors/audit.json
 */
import { writeFileSync } from "node:fs";
import { toHex } from "../src/bytes.ts";
import { encodeValue } from "../src/cbor.ts";
import { createIdentity } from "../src/identity.ts";
import { audit, auditEntries, auditEntryValue, auditPseudonym, canonicalIp, createAuditLog, DAY_MS, pruneAudit, truncateIp, type AuditEntry } from "../src/audit.ts";

const out = process.argv[2] ?? "../spec/vectors/audit.json";
const key = new Uint8Array(32).map((_, i) => i);
const peers = [createIdentity(new Uint8Array(32).fill(1), "classic").peerId, createIdentity(new Uint8Array(32).fill(2), "pq").peerId];

const ips = [
	"192.0.2.1",
	"203.0.113.255",
	"::ffff:192.0.2.1",
	"::FFFF:c000:0201",
	"2001:DB8::1",
	"2001:0db8:0000:0000:0000:0000:0000:0001",
	"2001:db8:0:0:1:0:0:1",
	"2001:db8:1:2:3:4:5:6",
	"2001:db8:0:1:0:0:0:1",
	"fe80::1%eth0",
	"::1",
	"::",
	"1::",
	"::1.2.3.4",
	"2001:db8:aaaa:bbbb::",
	"1.2.3",
	"256.1.1.1",
	"01.2.3.4",
	"1::2::3",
	"1:2:3:4:5:6:7:8:9",
	"12345::",
	"g::1",
	"",
].map((input) => {
	const c = canonicalIp(input);
	return { input, canonical: c ?? null, truncated: c ? truncateIp(c) : null };
});

const entryCases: AuditEntry[] = [
	{ time: 1798761600000, kind: "forbidden", peer: auditPseudonym(key, peers[0]!), ip: null, detail: "echo" },
	{ time: 1798761600001, kind: "token", peer: auditPseudonym(key, peers[1]!), ip: null, detail: "precheck:size" },
	{ time: 1798761600002, kind: "conn", peer: auditPseudonym(key, peers[0]!), ip: "2001:db8::1", detail: "protocol" },
	{ time: 1798761600003, kind: "rejected", peer: null, ip: "192.0.2.1", detail: "rate" },
	{ time: 1798761600004, kind: "dropped", peer: null, ip: null, detail: "17" },
	{ time: 1798761600005, kind: "invite", peer: auditPseudonym(key, peers[1]!), ip: null, detail: "expired 0123456789abcdef" },
	{ time: 1798761600006, kind: "open", peer: auditPseudonym(key, peers[0]!), ip: "2001:db8::1", detail: "in" },
	{ time: 1798761600007, kind: "call", peer: auditPseudonym(key, peers[0]!), ip: null, detail: "contacts.search" },
	{ time: 1798761600008, kind: "busy", peer: auditPseudonym(key, peers[1]!), ip: null, detail: "contacts.search" },
];

// Sequences: fixed log key, clock from outside.
const t0 = 1798761600000; // 2027-01-01T00:00:00Z
type Step = Record<string, unknown>;
type Kind = Exclude<AuditEntry["kind"], "dropped" | "invite">;
function sequence(o: { keepDays?: number; ipDays?: number; access?: boolean; rate: number; dayBytes?: number }) {
	let now = t0;
	const log = createAuditLog({ ...o, key, now: () => now });
	const steps: Step[] = [];
	const add = (at: number, kind: Kind, peer: number | null, ip: string | null, detail: string) => {
		now = at;
		const r = audit(log, kind, { peer: peer === null ? undefined : peers[peer], ip: ip ?? undefined, detail }, at);
		steps.push({ at, add: { kind, peer: peer === null ? null : toHex(peers[peer]!), ip, detail }, expect: r });
	};
	const show = () => steps.push({ entries: auditEntries(log).map((e) => toHex(encodeValue(auditEntryValue(e)))) });
	const prune = (at: number) => {
		pruneAudit(log, at);
		steps.push({ prune: at });
		show();
	};
	return { steps, add, show, prune };
}

const { steps, add, show, prune } = sequence({ rate: 3 });
add(t0, "forbidden", 0, null, "echo");
add(t0 + 10, "token", 1, null, "holder");
add(t0 + 20, "conn", 0, "::ffff:192.0.2.7", "transport");
add(t0 + 30, "rejected", null, "2001:db8:5::9", "ip");
add(t0 + 999, "rejected", null, "192.0.2.8", "rate");
add(t0 + 1000, "forbidden", 1, null, "admin.status");
add(t0 + 1500, "rejected", 0, "192.0.2.9", "admission");
show();
prune(t0 + 7 * DAY_MS); // exactly 7 days: not truncated yet
prune(t0 + 7 * DAY_MS + 25); // the first three older than 7 days
prune(t0 + 30 * DAY_MS + 15); // the first two older than 30 days
prune(t0 + 31 * DAY_MS);

// Other periods and the limit per day; the settings of each are in the vector.
type Settings = { keepDays: number; ipDays: number; access?: boolean; rate: number; dayBytes: number };
const logs: Array<Settings & { name: string; steps: Step[] }> = [];
function named(name: string, o: Settings): ReturnType<typeof sequence> {
	const s = sequence(o);
	logs.push({ name, ...o, steps: s.steps });
	return s;
}
{
	const s = named("ipDays 0: truncated when written; deleted after 2 days", { keepDays: 2, ipDays: 0, rate: 100, dayBytes: 1000 });
	s.add(t0, "conn", 0, "::ffff:192.0.2.7", "transport");
	s.add(t0 + 1, "rejected", null, "2001:db8:5::9", "ip");
	s.add(t0 + DAY_MS, "rejected", null, "192.0.2.8", "rate");
	s.show();
	s.prune(t0 + 2 * DAY_MS); // exactly 2 days: still there
	s.prune(t0 + 2 * DAY_MS + 1);
	s.prune(t0 + 3 * DAY_MS + 1);
}
{
	const s = named("longer: truncated after 30 days, deleted after 365", { keepDays: 365, ipDays: 30, rate: 100, dayBytes: 1000 });
	s.add(t0, "conn", 0, "192.0.2.7", "transport");
	s.add(t0 + 5, "rejected", null, "2001:db8:5::9", "ip");
	s.prune(t0 + 30 * DAY_MS); // exactly 30 days: not truncated yet
	s.prune(t0 + 30 * DAY_MS + 1);
	s.prune(t0 + 365 * DAY_MS + 5);
	s.prune(t0 + 365 * DAY_MS + 6);
}
{
	// 37 bytes each; the third does not fit, then the day is full, also for a shorter one
	const s = named("a full day: later entries are only counted, the next day states how many", { keepDays: 30, ipDays: 7, rate: 3, dayBytes: 100 });
	s.add(t0, "forbidden", 0, null, "echo");
	s.add(t0 + 1, "forbidden", 0, null, "echo");
	s.add(t0 + 2, "forbidden", 0, null, "echo");
	s.add(t0 + 3, "forbidden", 0, null, "echo"); // above the rate as well
	s.add(t0 + 5000, "rejected", null, null, "ip");
	s.add(t0 + DAY_MS - 1, "forbidden", 1, null, "echo");
	s.show();
	s.add(t0 + DAY_MS + 5000, "forbidden", 1, null, "echo");
	s.show();
}
{
	const s = named("accesses off: open and call are not written", { keepDays: 30, ipDays: 7, access: false, rate: 3, dayBytes: 1000 });
	s.add(t0, "open", 0, "192.0.2.7", "in");
	s.add(t0 + 1, "call", 0, null, "echo");
	s.add(t0 + 2, "forbidden", 0, null, "echo");
	s.show();
}
{
	// each part has its own rate and its own bytes per day
	const s = named("accesses on: many of them displace no other entry", { keepDays: 30, ipDays: 7, access: true, rate: 3, dayBytes: 150 });
	s.add(t0, "open", 0, "192.0.2.7", "in");
	s.add(t0 + 1, "call", 0, null, "echo");
	s.add(t0 + 2, "call", 0, null, "echo");
	s.add(t0 + 3, "call", 0, null, "echo"); // above the rate of accesses
	s.add(t0 + 4, "forbidden", 0, null, "echo");
	s.add(t0 + 4, "conn", 0, "192.0.2.7", "protocol");
	s.add(t0 + 1000, "call", 0, null, "echo"); // no room for `dropped`: the day is full for accesses
	s.add(t0 + 1001, "forbidden", 0, null, "admin.log");
	s.show();
	s.add(t0 + DAY_MS, "call", 1, null, "echo");
	s.add(t0 + DAY_MS, "forbidden", 1, null, "echo"); // same time: before the access
	s.show();
	s.prune(t0 + 7 * DAY_MS + 5);
	s.prune(t0 + 30 * DAY_MS + 5);
	s.prune(t0 + 31 * DAY_MS + 1);
}

writeFileSync(
	out,
	JSON.stringify(
		{
			description: "Audit log (SPEC 9.3, 13.3): pseudonym = BLAKE2s-128(key = log key, peer-id); IP addresses canonical (IPv4 dotted, IPv6 per RFC 5952, IPv4 in IPv6 as IPv4, without zone) and truncated (IPv4 /24, IPv6 /48); entry = CBOR [time-ms, kind, peer / null, ip / null, detail]; sequence with rate 3 per second (window starts at the first entry), truncation after more than 7 days, deletion after more than 30 days; logs = the same with other settings (keepDays, ipDays, rate per second, dayBytes = limit per day in UTC; the first entry without room fills the day; access = also write open and call, which have their own rate and bytes per day, entries are read by time and at the same time those of the other kinds first).",
			logKey: toHex(key),
			pseudonyms: peers.map((p) => ({ peerId: toHex(p), pseudonym: toHex(auditPseudonym(key, p)) })),
			ips,
			entries: entryCases.map((e) => ({ time: e.time, kind: e.kind, peer: e.peer && toHex(e.peer), ip: e.ip, detail: e.detail, cbor: toHex(encodeValue(auditEntryValue(e))) })),
			log: { rate: 3, steps },
			logs,
		},
		null,
		"\t",
	) + "\n",
);
console.log(`${out}: ${ips.length} addresses, ${entryCases.length} entries, ${steps.length} steps, ${logs.length} more sequences`);
