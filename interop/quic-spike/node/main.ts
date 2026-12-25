/**
 * The program of the trial in Node.js (PLANUNG QU4, QU5), over TCP, UDX and a protocol of our own
 * (`own…`, see own/settings.ts): the same arguments as ../go and ../rust, see ../go/main.go.
 * The client prints one line of JSON.
 */
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { parseArgs } from "node:util";
import type { Profile } from "../../../js/src/identity.ts";
import { dialTcp, respond, tcpLink, type Call, type Link } from "./link.ts";
import { dialOwn, listenOwn, type OwnLink } from "./own/endpoint.ts";
import { SETTINGS } from "./own/settings.ts";
import { dialUdx, listenUdx, raw } from "./udx.ts";

const [part, ...rest] = process.argv.slice(2);
const text = (d: string) => ({ type: "string" as const, default: d });
// "-name" as in the other languages
const { values: o } = parseArgs({ args: rest.map((a) => a.replace(/^-(?=[a-z])/, "--")), options: { listen: text("127.0.0.1:0"), connect: text(""), profile: text("pq"), transport: text("udx"), bench: text("echo"), n: text("20"), parallel: text("1"), seconds: text("5"), size: text("200"), fast: { type: "boolean", default: false }, only: text(""), local: text("") } });
const profile = o.profile as Profile;
const [n, parallel, seconds, size] = [o.n, o.parallel, o.seconds, o.size].map(Number);
const address = (s: string) => ({ host: s.split(":")[0], port: Number(s.split(":")[1]) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Nanoseconds since 1970, the same clock as in the other programs. */
const now = () => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));

/** Each setting of our own protocol has a port next to the one of TCP. */
const portOf = (name: string) => 2000 + 1000 * Object.keys(SETTINGS).indexOf(name);

// ---- server

/** E = echo, D = data for some milliseconds, I = items at a fixed interval. */
async function serveCall(c: Call, fast?: (m: Uint8Array) => void): Promise<void> {
	const got = await c.recv();
	if (!got?.length) return;
	const m = Buffer.from(got.buffer, got.byteOffset, got.length);
	if (m[0] === 0x45) await c.last(m);
	else if (m[0] === 0x44) {
		const [end, chunk] = [performance.now() + m.readUInt32BE(1), new Uint8Array(32768)];
		while (performance.now() < end) await c.send(chunk);
		await c.closeSend();
	} else if (m[0] === 0x49) {
		const [count, every, start] = [m.readUInt32BE(1), m.readUInt32BE(5), performance.now()];
		for (let i = 0; i < count; i++) {
			const wait = start + (i + 1) * every - performance.now();
			if (wait > 0) await sleep(wait);
			const item = Buffer.alloc(200);
			item.writeUInt32BE(i);
			item.writeBigUInt64BE(now(), 4);
			if (m[9] && fast) fast(item);
			else await c.send(item);
		}
		if (m[9]) await sleep(500); // the last ones are on their way
		await c.closeSend();
	}
	while (await c.recv());
}

function serve(): void {
	// to measure memory: without what is only waiting to be cleaned up (needs --expose-gc)
	process.on("SIGUSR2", () => (globalThis as { gc?: () => void }).gc?.());
	const { host, port } = address(o.listen);
	const quiet = (c: Call, fast?: (m: Uint8Array) => void) => void serveCall(c, fast).catch(() => {});
	if (!o.only || o.only === "udx") listenUdx(host, port, profile, quiet);
	for (const name in SETTINGS) void listenOwn(host, port + portOf(name), profile, SETTINGS[name], quiet);
	createServer({ noDelay: true }, (s) => {
		s.on("error", () => {});
		respond(s, profile).then((c) => tcpLink(c, quiet), () => {});
	}).listen(port, host, () => console.log(`listening ${host}:${port}`));
}

// ---- client

type Result = Record<string, number | boolean>;

function spread(d: number[]): Result {
	if (!d.length) return { count: 0 };
	d.sort((a, b) => a - b);
	const at = (p: number) => d[Math.min(d.length - 1, Math.floor((d.length * p) / 100))];
	return { count: d.length, p50: at(50), p95: at(95), p99: at(99), max: at(100) };
}

const dial = (): Promise<Link> => {
	const { host, port } = address(o.connect);
	const late = new Promise<never>((_, no) => setTimeout(() => no(new Error("no connection within 15 s")), 15_000).unref());
	const own = SETTINGS[o.transport];
	if (own) return Promise.race([dialOwn(host, port + portOf(o.transport), profile, own), late]);
	return Promise.race([o.transport === "tcp" ? dialTcp(host, port, profile) : dialUdx(host, port, profile, o.transport === "udx1"), late]);
};

async function echo(l: Link, bytes: number): Promise<number> {
	const start = performance.now();
	const c = l.open();
	const m = new Uint8Array(bytes);
	m[0] = 0x45;
	await c.last(m);
	const got = await c.recv();
	const took = performance.now() - start;
	if (got?.length !== bytes || (await c.recv())) throw new Error("wrong echo");
	return took;
}

const benches: Record<string, (l: Link) => Promise<Result>> = {
	async echo(l) {
		const [end, all] = [performance.now() + seconds * 1000, [] as number[]];
		const one = async () => {
			while (performance.now() < end) all.push(await echo(l, size));
		};
		await Promise.all(Array.from({ length: parallel }, one));
		return { ...spread(all), perSecond: all.length / seconds };
	},
	/** n calls per second, each starts at its time and waits for no other. */
	async rate(l) {
		const [start, all] = [performance.now(), [] as Array<Promise<number>>];
		for (let i = 0; i < seconds * n; i++) {
			const wait = start + ((i + 1) * 1000) / n - performance.now();
			if (wait > 0) await sleep(wait);
			all.push(echo(l, size));
		}
		return spread(await Promise.all(all));
	},
	async down(l) {
		const start = performance.now();
		let total = 0;
		const ask = Buffer.alloc(5, 0x44);
		ask.writeUInt32BE(seconds * 1000, 1);
		const one = async () => {
			const c = l.open();
			await c.last(ask);
			for (let m; (m = await c.recv()); ) total += m.length;
		};
		await Promise.all(Array.from({ length: parallel }, one));
		// more than `mbit` for the seconds: what the other side has buffered still comes
		return { mbit: (total * 8) / 1e6 / ((performance.now() - start) / 1000), bytes: total };
	},
	/** The way of an item from the server to here; both run on the same computer. */
	async items(l) {
		const all: number[] = [];
		const add = (m: Uint8Array) => void all.push(Number(now() - Buffer.from(m).readBigUInt64BE(4)) / 1e6);
		l.onFast?.(add);
		const ask = Buffer.alloc(10, 0x49);
		ask.writeUInt32BE(n, 1);
		ask.writeUInt32BE(10, 5);
		ask[9] = o.fast ? 1 : 0;
		const c = l.open();
		await c.last(ask);
		for (let m; (m = await c.recv()); ) add(m);
		return { ...spread(all), lost: n - all.length };
	},
	/** Echoes one after another; after a third of the time from a new port, or from the address `local`. */
	async move(l) {
		const [start, all] = [performance.now(), [] as number[]];
		let moved = false;
		while (performance.now() < start + seconds * 1000) {
			if (!moved && performance.now() > start + seconds * 333) {
				await (l as OwnLink).move(o.local || "0.0.0.0");
				moved = true;
			}
			all.push(await echo(l, size));
		}
		return spread(all);
	},
	/** A connection for somebody else to attack: prints its numbers, then an echo every 50 ms. */
	async hold(l) {
		await echo(l, 200); // so that there is a packet with data to repeat
		if (l.numbers) console.log(JSON.stringify(l.numbers));
		const [end, all] = [performance.now() + seconds * 1000, [] as number[]];
		while (performance.now() < end) {
			const late = new Promise<never>((_, no) => setTimeout(() => no(new Error("no answer within 5 s")), 5000).unref());
			all.push(await Promise.race([echo(l, 200), late]));
			await sleep(50);
		}
		return spread(all);
	},
};

async function connects(): Promise<Result> {
	const all: number[] = [];
	for (let i = 0; i < n; i++) {
		const start = performance.now();
		const l = await dial();
		await echo(l, 8);
		all.push(performance.now() - start);
		await l.close();
	}
	return spread(all);
}

/** n connections that stay open, with one call in each. */
async function many(): Promise<Result> {
	const all: Link[] = [];
	for (let i = 0; i < n; i++) all.push(await dial());
	await Promise.all(all.map((l) => echo(l, 1000)));
	console.log("open");
	await sleep(seconds * 1000);
	return { count: n };
}

async function client(): Promise<void> {
	let r: Result;
	if (o.bench === "connect") r = await connects();
	else if (o.bench === "many") r = await many();
	else {
		const l = await dial();
		r = await benches[o.bench](l);
		await l.close();
	}
	console.log(JSON.stringify(r));
}

/** Says when this program stood still: then a value shows the load of the computer, not the connection. */
function watch(): void {
	let last = performance.now();
	setInterval(() => {
		const now = performance.now();
		if (now - last > 400) console.error(`STOOD STILL ${Math.round(now - last)} ms: ${process.argv.slice(2, 9).join(" ")}`);
		last = now;
	}, 50).unref();
}

const run = async () => {
	watch();
	if (part === "serve") return serve();
	if (part === "client") await client();
	else if (part === "raw" || part === "raw-serve") {
		const bytes = await raw(address(o.listen), address(o.connect), part === "raw-serve", randomBytes(part === "raw" ? Number(o.size) : 0));
		if (part === "raw") console.log(JSON.stringify({ bytes }));
	} else throw new Error("serve, client, raw-serve or raw");
	process.exit(0);
};
run().catch((e: Error) => {
	console.error(`${(e as { code?: string }).code ?? "error"}: ${e.message.split("\n")[0]}`);
	process.exit(1);
});
