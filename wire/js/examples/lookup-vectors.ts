/**
 * Erzeugt vectors/lookup.json (SPEC 2, PLANUNG 4.5):
 *
 *   node examples/lookup-vectors.ts ../vectors/lookup.json
 *
 * - `scopes`: Art einer Multiaddr. `public` wird veröffentlicht; gewählt werden aus fremden
 *   Records alle außer `loopback`, `unspecified`, `multicast` und `local`.
 * - `own`: Schritte des eigenen Records (Seed 1, Profil classic, ttl 4 s): `seq` nach
 *   `max(jetzt, letzte + 1)`, neu nach ¾ der ttl oder wenn sich die Adressen ändern; am Ende
 *   die Bytes des letzten Records.
 */
import { writeFileSync } from "node:fs";
import { createAddressBook } from "../src/addrrecord.ts";
import { toHex } from "../src/bytes.ts";
import { createIdentity } from "../src/identity.ts";
import { addrScope, createLookup, ownRecord, setAnnounce } from "../src/lookup.ts";
import { parseMultiaddr } from "../src/multiaddr.ts";

const scopes: Array<[string, string]> = [
	"/ip4/203.0.113.7/tcp/4100",
	"/ip4/0.0.0.0/tcp/4100",
	"/ip4/0.1.2.3/tcp/1",
	"/ip4/127.0.0.1/tcp/4100",
	"/ip4/127.255.255.254/tcp/1",
	"/ip4/10.1.2.3/tcp/1",
	"/ip4/172.16.0.1/tcp/1",
	"/ip4/172.31.255.255/tcp/1",
	"/ip4/172.32.0.1/tcp/1",
	"/ip4/192.168.1.10/tcp/1",
	"/ip4/192.169.1.10/tcp/1",
	"/ip4/169.254.1.1/tcp/1",
	"/ip4/224.0.0.251/tcp/5353",
	"/ip4/255.255.255.255/tcp/1",
	"/ip4/100.64.0.1/tcp/1",
	"/ip6/2001:db8::1/tcp/4100",
	"/ip6/::/tcp/4100",
	"/ip6/::1/tcp/4100",
	"/ip6/fe80::1/tcp/1",
	"/ip6/febf::1/tcp/1",
	"/ip6/fec0::1/tcp/1",
	"/ip6/fd12:3456::1/tcp/1",
	"/ip6/fc00::1/tcp/1",
	"/ip6/ff02::fb/tcp/1",
	"/ip6/::ffff:127.0.0.1/tcp/1",
	"/ip6/::ffff:192.168.0.1/tcp/1",
	"/ip6/::ffff:8.8.8.8/tcp/1",
	"/dns/knoten.example.org/tcp/443",
	"/dns4/localhost/tcp/1",
	"/dns6/a.b.LOCALHOST/tcp/1",
	"/dns/drucker.local/tcp/1",
	"/dns/localhostx/tcp/1",
	"/unix/tmp/node.sock",
	"/alg-relay/b5uaycolxb2uh2f27k2rvizwdjr7mzs4nrki3j3rxujo7md23r7e3hfa",
].map((t) => [t, addrScope(parseMultiaddr(t))]);

const id = createIdentity(new Uint8Array(32).fill(1), "classic");
const a1 = ["/ip4/203.0.113.7/tcp/4100"];
const a2 = ["/ip4/203.0.113.7/tcp/4100", "/dns/knoten.example.org/tcp/443"];
const l = createLookup(id, createAddressBook(), a1.map(parseMultiaddr), { ttlS: 4 });
const steps: Array<{ now: number; announce?: string[]; seq: number }> = [];
const step = (now: number, announce?: string[]) => {
	if (announce) setAnnounce(l, announce.map(parseMultiaddr));
	ownRecord(l, now);
	steps.push({ now, ...(announce ? { announce } : {}), seq: l.own!.seq });
};
step(1_800_000_000_000);
step(1_800_000_002_999); // vor ¾ der ttl: derselbe Record
step(1_800_000_003_000); // ¾ der ttl: neu
step(1_799_999_000_000); // Uhr zurückgestellt: der Record gilt weiter
step(1_799_999_000_000, a2); // neue Adressen: seq = letzte + 1
step(1_800_000_010_000);
const out = {
	comment: "Erzeugt von js/examples/lookup-vectors.ts (SPEC 2, PLANUNG 4.5).",
	scopes,
	own: { seed: "01".repeat(32), profile: "classic", ttl: 4, announce: a1, steps, record: toHex(ownRecord(l, 1_800_000_010_000)) },
};
writeFileSync(process.argv[2] ?? "../vectors/lookup.json", JSON.stringify(out, null, "\t") + "\n");
console.log(`lookup.json: ${scopes.length} Adressen, ${steps.length} Schritte`);
