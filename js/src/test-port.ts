// For tests: a port for a node whose address is needed before it runs.
import { randomInt } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";

/**
 * Below the ports that the system gives out by itself (Linux from 32768, Windows and macOS from 49152):
 * between the look and the start of the node no other program gets the port by chance (PLANUNG MB25).
 */
const FIRST = 20_000;
const PORTS = 12_000;
/** Goes to every port once: 7 919 is a prime that does not divide PORTS. */
const STEP = 7_919;
let next = randomInt(PORTS);

/** A port on 127.0.0.1 that is free for TCP and for UDP: Windows keeps different ranges of each for itself. */
export async function freePort(): Promise<number> {
	for (let i = 0; i < PORTS; i++) {
		const port = FIRST + next;
		next = (next + STEP) % PORTS;
		if ((await tcpFree(port)) && (await udpFree(port))) return port;
	}
	throw new Error("no free port");
}

const tcpFree = (port: number) =>
	new Promise<boolean>((resolve) => {
		const s = createServer();
		s.once("error", () => resolve(false));
		s.listen({ port, host: "127.0.0.1", exclusive: true }, () => s.close(() => resolve(true)));
	});

const udpFree = (port: number) =>
	new Promise<boolean>((resolve) => {
		const s = createSocket("udp4");
		s.once("error", () => s.close(() => resolve(false)));
		s.bind({ port, address: "127.0.0.1", exclusive: true }, () => s.close(() => resolve(true)));
	});
