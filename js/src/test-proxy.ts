// For tests: a computer that has crashed or gone, without telling the other side.
import { createServer, connect as netConnect, type AddressInfo, type Socket } from "node:net";

type T = { after: (f: () => void) => void };

/** TCP proxy that can freeze: then it swallows everything in both directions without closing, like a computer that has crashed. */
export async function freezingProxy(t: T, to: number): Promise<{ port: number; freeze: () => void }> {
	let frozen = false;
	const sockets: Socket[] = [];
	const server = createServer((a) => {
		const b = netConnect({ host: "127.0.0.1", port: to });
		sockets.push(a, b);
		a.on("data", (d) => frozen || b.write(d));
		b.on("data", (d) => frozen || a.write(d));
		a.on("error", () => {});
		b.on("error", () => {});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const s of sockets) s.destroy();
		server.close();
	});
	return { port: (server.address() as AddressInfo).port, freeze: () => (frozen = true) };
}
