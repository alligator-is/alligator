/**
 * Somebody sends packets to a server of our own protocol (PLANUNG QU5) from another address.
 *
 *   stranger.ts forged <ip:port> <number of the connection> <packets>   random content
 *   stranger.ts repeated <ip:port> <a real packet> <packets>            with data, seen on the way
 *   stranger.ts begin <ip:port> - <packets>                             beginnings of handshakes
 */
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { DATA, INIT } from "./wire.ts";

const [what, to, given, packets] = process.argv.slice(2);
const [host, port] = to.split(":");
const u = createSocket("udp4");
let back = 0;
u.on("message", (m) => (back += m.length));
const real = Buffer.from(given === "-" ? "" : given, "hex");
const make: Record<string, () => Buffer> = {
	forged: () => Buffer.concat([Buffer.of(DATA), real, randomBytes(1200)]),
	repeated: () => real,
	// the first of three parts, with a new number each time
	begin: () => Buffer.concat([Buffer.of(INIT), randomBytes(8), Buffer.alloc(16), Buffer.of(0, 3, 0, 4, 0), randomBytes(1024)], 1200),
};
let sent = 0;
for (let i = 0; i < Number(packets); i++) {
	const p = make[what]();
	sent += p.length;
	await new Promise<void>((r) => u.send(p, Number(port), host, () => r()));
}
await new Promise((r) => setTimeout(r, 200));
console.log(JSON.stringify({ sent, back }));
u.close();
