import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { findIgd, igdControl, IGD_MAX_BODY, IGD_MAX_LOCATIONS_PER_HOST, ssdpLocation, xmlTags } from "./igd.ts";
import { multiaddrText } from "./multiaddr.ts";
import { portMapLoop, PORT_MAP_LEASE_MS, PORT_MAP_RENEW_MS, PORT_MAP_RETRY_MS, PORT_MAP_TIMEOUT_MS, type PortMap, type PortMapTest } from "./portmap.ts";

// A fake gateway on 127.0.0.1; the search goes there instead of to the multicast group, so
// the router of this machine is never asked.

const IP2 = "urn:schemas-upnp-org:service:WANIPConnection:2";
const IP1 = "urn:schemas-upnp-org:service:WANIPConnection:1";
const PPP = "urn:schemas-upnp-org:service:WANPPPConnection:1";
const IGD1 = "urn:schemas-upnp-org:device:InternetGatewayDevice:1";

const service = (type: string, control: string) => `<service><serviceType>${type}</serviceType><serviceId>x</serviceId><SCPDURL>/scpd.xml</SCPDURL><controlURL>${control}</controlURL><eventSubURL>/evt</eventSubURL></service>`;
const description = (services: string, base = "") => `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">${base}<device><deviceType>${IGD1}</deviceType><serviceList>${service("urn:schemas-upnp-org:service:Layer3Forwarding:1", "/l3f")}</serviceList>
<deviceList><device><deviceList><device><serviceList>${services}</serviceList></device></deviceList></device></deviceList></device></root>`;
const envelope = (body: string) => `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${body}</s:Body></s:Envelope>`;
const fault = (code: number) => envelope(`<s:Fault><faultcode>s:Client</faultcode><detail><UPnPError><errorCode>${code}</errorCode></UPnPError></detail></s:Fault>`);

type Call = { action: string; soapAction: string; args: Record<string, string> };
type Gateway = {
	port: number;
	/** times of searches (first target of each batch) and requested paths */
	searches: number;
	paths: string[];
	calls: Call[];
	of: (action: string) => Call[];
	test: PortMapTest;
};
type Behaviour = {
	/** answers to a search; default: one with the description of this gateway */
	answers?: (port: number, target: string) => (string | Buffer)[];
	/** GET; default: the description */
	get?: (req: IncomingMessage, res: ServerResponse) => void;
	external?: string;
	/** status and body for an action, `null` for no answer; default: success */
	soap?: (c: Call) => { status: number; body: string } | null | undefined;
	services?: string;
};

const found = (location: string, st: string) => `HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=120\r\nST: ${st}\r\nUSN: uuid:1::${st}\r\nEXT:\r\nLOCATION: ${location}\r\n\r\n`;

async function fakeGateway(t: TestContext, b: Behaviour = {}): Promise<Gateway> {
	const http = createServer((req, res) => {
		g.paths.push(`${req.method} ${req.url}`);
		if (req.method === "GET") {
			if (b.get) return b.get(req, res);
			return void res.setHeader("Content-Type", "text/xml").end(description(b.services ?? service(IP1, "/ctl")));
		}
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", () => {
			const soapAction = String(req.headers.soapaction);
			const action = soapAction.replace(/^.*#|"$/g, "");
			const tags = xmlTags(body);
			const call: Call = { action, soapAction, args: Object.fromEntries(tags.filter((x) => !x.end && x.name.startsWith("New")).map((x) => [x.name, x.text])) };
			g.calls.push(call);
			const own = b.soap?.(call);
			if (own === null) return; // no answer
			const inner = action === "GetExternalIPAddress" ? `<NewExternalIPAddress>${b.external ?? "203.0.113.2"}</NewExternalIPAddress>` : "";
			const r = own ?? { status: 200, body: envelope(`<u:${action}Response xmlns:u="${IP1}">${inner}</u:${action}Response>`) };
			res.writeHead(r.status, { "Content-Type": "text/xml" }).end(r.body);
		});
	});
	await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
	const port = (http.address() as AddressInfo).port;
	const udp = createSocket("udp4");
	udp.on("message", (msg, from) => {
		const target = /\r\nST: (.*)\r\n/.exec(String(msg))![1]!;
		if (target === IGD1) g.searches++;
		const answers = b.answers ? b.answers(port, target) : target === IGD1 ? [found(`http://127.0.0.1:${port}/desc.xml`, target)] : [];
		for (const a of answers) udp.send(a, from.port, from.address);
	});
	await new Promise<void>((r) => udp.bind(0, "127.0.0.1", r));
	t.after(() => {
		udp.close();
		http.closeAllConnections();
		http.close();
	});
	const g: Gateway = {
		port,
		searches: 0,
		paths: [],
		calls: [],
		of: (action) => g.calls.filter((c) => c.action === action),
		test: { search: { locals: ["127.0.0.1"], to: { host: "127.0.0.1", port: udp.address().port } } },
	};
	return g;
}

const start = (t: TestContext, ports: number[], o: PortMapTest, udp: number[] = []): PortMap => {
	const m = portMapLoop(ports, udp, o);
	t.after(() => m.stop());
	return m;
};
const texts = (m: PortMap) => m.mapped().map(multiaddrText);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 30_000): Promise<void> {
	for (const end = Date.now() + ms; !ok(); await sleep(5)) assert.ok(Date.now() < end, `not in time: ${what}`);
}

test("same times as in Go and Rust (D7)", () => {
	assert.deepEqual([PORT_MAP_LEASE_MS, PORT_MAP_RENEW_MS, PORT_MAP_RETRY_MS, PORT_MAP_TIMEOUT_MS], [3_600_000, 1_800_000, 300_000, 5_000]);
});

test("maps each port, names the external address, deletes on stop", async (t) => {
	const g = await fakeGateway(t);
	const m = start(t, [4100, 4101], g.test);
	assert.deepEqual(m.mapped(), []);
	await until("mapped", () => m.mapped().length === 2);
	assert.deepEqual(texts(m), ["/ip4/203.0.113.2/tcp/4100", "/ip4/203.0.113.2/tcp/4101"]);
	const adds = g.of("AddPortMapping");
	assert.equal(adds[0]!.soapAction, `"${IP1}#AddPortMapping"`);
	assert.deepEqual(adds.map((c) => c.args), [4100, 4101].map((p) => ({
		NewRemoteHost: "", NewExternalPort: `${p}`, NewProtocol: "TCP", NewInternalPort: `${p}`, NewInternalClient: "127.0.0.1",
		NewEnabled: "1", NewPortMappingDescription: "alligator", NewLeaseDuration: "3600",
	})));
	assert.equal(g.of("DeletePortMapping").length, 0);
	await m.stop();
	assert.deepEqual(m.mapped(), []);
	assert.deepEqual(g.of("DeletePortMapping").map((c) => c.args), [4100, 4101].map((p) => ({ NewRemoteHost: "", NewExternalPort: `${p}`, NewProtocol: "TCP" })));
	await m.stop(); // once more: nothing
	assert.equal(g.of("DeletePortMapping").length, 2);
});

test("renews at the same gateway without a new search", async (t) => {
	const g = await fakeGateway(t);
	const m = start(t, [4100], { ...g.test, renewMs: 30 });
	await until("three rounds", () => g.of("AddPortMapping").length >= 3);
	assert.deepEqual(texts(m), ["/ip4/203.0.113.2/tcp/4100"]);
	assert.equal(g.paths.filter((p) => p === "GET /desc.xml").length, 1);
	await m.stop();
	const n = g.calls.length;
	await sleep(100);
	assert.equal(g.calls.length, n, "nothing after stop");
	assert.equal(g.of("DeletePortMapping").length, 1);
});

test("a refused port is no candidate and is not deleted; the next search comes after the wait", async (t) => {
	const refuse = new Set(["4100"]);
	const g = await fakeGateway(t, { soap: (c) => (c.action === "AddPortMapping" && refuse.has(c.args.NewExternalPort!) ? { status: 500, body: fault(718) } : undefined) });
	const one = start(t, [4100, 4101], g.test);
	await until("one of two", () => one.mapped().length === 1);
	assert.deepEqual(texts(one), ["/ip4/203.0.113.2/tcp/4101"]);
	await one.stop();
	// 4100 belongs to another machine: deleting it would take its forwarding away
	assert.deepEqual(g.of("DeletePortMapping").map((c) => c.args.NewExternalPort), ["4101"]);

	const all = start(t, [4100], { ...g.test, retryMs: 30 });
	await until("looks again", () => g.paths.filter((p) => p === "GET /desc.xml").length >= 3);
	assert.deepEqual(all.mapped(), []);
	refuse.clear();
	await until("later granted", () => all.mapped().length === 1);
	await all.stop();
	assert.equal(g.of("DeletePortMapping").length, 2);
});

test("a lost forwarding is no candidate any more", async (t) => {
	let ok = true;
	const g = await fakeGateway(t, { soap: () => (ok ? undefined : { status: 500, body: fault(501) }) });
	const m = start(t, [4100], { ...g.test, renewMs: 30 });
	await until("mapped", () => m.mapped().length === 1);
	ok = false;
	await until("lost", () => m.mapped().length === 0);
});

test("a lost search goes out again", async (t) => {
	let seen = 0;
	const g = await fakeGateway(t, { answers: (port, st) => (st === IGD1 && ++seen > 2 ? [found(`http://127.0.0.1:${port}/desc.xml`, st)] : []) });
	const m = start(t, [4100], g.test);
	await until("mapped", () => m.mapped().length === 1);
	assert.equal(g.searches, 3);
});

test("no gateway: no address, stop ends the search at once", async (t) => {
	const g = await fakeGateway(t, { answers: () => [] });
	const m = start(t, [4100], { ...g.test, timeoutMs: 100, retryMs: 20 });
	await until("searches again", () => g.searches >= 3);
	assert.deepEqual(m.mapped(), []);
	await m.stop();
	const long = start(t, [4100], g.test);
	await sleep(50);
	const t0 = performance.now();
	await long.stop();
	assert.ok(performance.now() - t0 < 1000, "stop does not wait for the deadline");
	assert.deepEqual(g.calls, []);
	// a machine without a private IPv4 address does not search
	assert.equal(await findIgd(AbortSignal.timeout(5000), { ...g.test.search, locals: [] }), undefined);
});

test("no answer to a request: deadline, and stop deletes the forwarding that may exist", async (t) => {
	const g = await fakeGateway(t, { soap: (c) => (c.action === "AddPortMapping" ? null : undefined) });
	const m = start(t, [4100], { ...g.test, timeoutMs: 500 });
	await until("asked", () => g.of("AddPortMapping").length === 1);
	await sleep(600);
	assert.deepEqual(m.mapped(), []);
	await m.stop();
	assert.deepEqual(g.of("DeletePortMapping").map((c) => c.args.NewExternalPort), ["4100"]);
	// the same when stop comes in the middle of the request
	const mid = start(t, [4102], g.test);
	await until("asked", () => g.of("AddPortMapping").length === 2);
	await mid.stop();
	assert.deepEqual(g.of("DeletePortMapping").map((c) => c.args.NewExternalPort), ["4100", "4102"]);
});

test("found again, it is still known what the gateway forwards, also before it is asked again", async (t) => {
	const g = await fakeGateway(t, { external: "0.0.0.0", soap: (c) => (c.action === "GetExternalIPAddress" && g.of(c.action).length === 2 ? null : undefined) });
	const m = start(t, [4100, 4101], { ...g.test, retryMs: 20 });
	await until("asked again", () => g.of("GetExternalIPAddress").length === 2);
	await m.stop();
	assert.equal(g.of("AddPortMapping").length, 2);
	assert.deepEqual(g.of("DeletePortMapping").map((c) => c.args.NewExternalPort), ["4100", "4101"]);
});

test("a gateway that does not answer the deletion holds up stop only until the deadline", async (t) => {
	const g = await fakeGateway(t, { soap: (c) => (c.action === "DeletePortMapping" ? null : undefined) });
	const m = start(t, [4100, 4101, 4102], { ...g.test, timeoutMs: 500 });
	await until("mapped", () => m.mapped().length === 3);
	const t0 = performance.now();
	await m.stop();
	assert.ok(performance.now() - t0 < 1500);
});

test("the external address is checked; a forwarding without a usable one is still deleted", async (t) => {
	for (const external of ["0.0.0.0", "127.0.0.1", "224.0.0.1", "255.255.255.255", "", "203.0.113", "router.example", "203.0.113.2/tcp/1", "2001:db8::1", "::ffff:0.0.0.0"]) {
		const g = await fakeGateway(t, { external });
		const m = start(t, [4100], { ...g.test, retryMs: 20 });
		// without a usable address it looks for a gateway again
		await until(`second search after "${external}"`, () => g.of("AddPortMapping").length >= 2 && g.paths.filter((p) => p === "GET /desc.xml").length >= 2);
		assert.deepEqual(m.mapped(), [], external);
		await m.stop();
		assert.equal(g.of("DeletePortMapping").length, 1, external);
	}
	const g = await fakeGateway(t, { external: "::ffff:203.0.113.9" });
	const m = start(t, [4100], g.test);
	await until("mapped", () => m.mapped().length === 1);
	assert.deepEqual(texts(m), ["/ip4/203.0.113.9/tcp/4100"]);
});

test("oversized and malformed answers count as none", async (t) => {
	const good = description(service(IP1, "/ctl"));
	const bodies: Record<string, (res: ServerResponse) => void> = {
		"too long": (res) => res.end(good + " ".repeat(IGD_MAX_BODY)),
		"without end": (res) => {
			const more = () => {
				while (!res.destroyed && res.write("x".repeat(16384)));
			};
			res.on("drain", more).on("error", () => {});
			more();
		},
		"broken off": (res) => {
			res.writeHead(200, { "Content-Length": "5000" });
			res.write(good.slice(0, 300), () => res.destroy());
		},
		"cut XML": (res) => res.end(good.slice(0, good.indexOf("</controlURL>"))),
		"no service": (res) => res.end(description("")),
		"no XML": (res) => res.end("\0\x01<<<>>>&&&<!--<!--"),
		empty: (res) => res.end(),
		"404 with a description": (res) => res.writeHead(404).end(good),
		redirect: (res) => res.writeHead(302, { Location: "/other.xml" }).end(),
	};
	await Promise.all(Object.entries(bodies).map(async ([what, answer]) => {
		const g = await fakeGateway(t, { get: (req, res) => (req.url === "/desc.xml" ? answer(res) : void res.end(good)) });
		assert.equal(await findIgd(AbortSignal.timeout(1000), g.test.search), undefined, what);
		assert.deepEqual(g.paths, ["GET /desc.xml"], what);
	}));
	// answers to AddPortMapping: too long, not XML, success without the response element
	for (const body of ["x".repeat(IGD_MAX_BODY + 1), "\0<", envelope(""), fault(501)]) {
		const g = await fakeGateway(t, { soap: (c) => (c.action === "AddPortMapping" ? { status: 200, body } : undefined) });
		const m = start(t, [4100], { ...g.test, retryMs: 20 });
		await until("second search", () => g.paths.filter((p) => p === "GET /desc.xml").length >= 2);
		assert.deepEqual(m.mapped(), []);
	}
});

test("bad answers to the search do not hide the gateway behind them", async (t) => {
	const g = await fakeGateway(t, {
		answers: (port, target) => {
			if (target !== IGD1) return [];
			const url = `http://127.0.0.1:${port}/desc.xml`;
			return [Buffer.alloc(0), Buffer.from([0, 255, 13, 10]), "HTTP/1.1 200 OK", found("::::", target), found(url, "upnp:rootdevice"), found("http://127.0.0.1:0/", target), found("http://127.0.0.1:1/closed", target), found(url, target)];
		},
	});
	const m = start(t, [4100], g.test);
	await until("mapped", () => m.mapped().length === 1);
});

test("a description or control URL on another host is not requested", async (t) => {
	// localhost would lead to the same server: only the check keeps the node from asking
	const other = await fakeGateway(t, { answers: (port, target) => [found(`http://localhost:${port}/desc.xml`, target), found(`https://127.0.0.1:${port}/desc.xml`, target), found(`http://a@127.0.0.1:${port}/desc.xml`, target)] });
	const control = await fakeGateway(t, { get: (req, res) => void res.end(description(service(IP1, `http://localhost:${req.socket.localPort}/ctl`))) });
	const gateways = await Promise.all([other, control].map((g) => findIgd(AbortSignal.timeout(1000), g.test.search)));
	assert.deepEqual(gateways, [undefined, undefined]);
	assert.deepEqual(other.paths, []);
	assert.deepEqual(control.paths, ["GET /desc.xml"]);
});

test("one address gets only a few descriptions fetched", async (t) => {
	const g = await fakeGateway(t, { answers: (port, target) => Array.from({ length: 10 }, (_, i) => found(`http://127.0.0.1:${port}/${i}`, target)), get: (_req, res) => void res.end("<root/>") });
	assert.equal(await findIgd(AbortSignal.timeout(1000), g.test.search), undefined);
	assert.equal(g.paths.length, IGD_MAX_LOCATIONS_PER_HOST);
});

test("only private and link-local addresses may answer", () => {
	const answer = (host: string) => found(`http://${host}:5000/d.xml`, IGD1);
	for (const ip of ["192.168.1.1", "10.0.0.1", "172.16.0.1", "169.254.1.1"]) {
		assert.equal(ssdpLocation(answer(ip), ip, false)?.href, `http://${ip}:5000/d.xml`);
		assert.equal(ssdpLocation(answer("192.168.1.2"), ip, false), undefined, "another host");
		assert.equal(ssdpLocation(answer(ip), ip, true), undefined, "search over loopback");
	}
	for (const ip of ["203.0.113.1", "127.0.0.1", "0.0.0.0", "224.0.0.1", "172.32.0.1"]) assert.equal(ssdpLocation(answer(ip), ip, false), undefined, ip);
	assert.equal(ssdpLocation(answer("192.168.1.1").replace("200 OK", "404 Not Found"), "192.168.1.1", false), undefined);
	assert.equal(ssdpLocation(answer("192.168.1.1") + " ".repeat(2048), "192.168.1.1", false), undefined);
	// header names in any case, line ends without CR
	assert.ok(ssdpLocation(answer("192.168.1.1").replace("LOCATION", "Location").replaceAll("\r\n", "\n"), "192.168.1.1", false));
});

test("control URL from the description: best service, relative URLs, URLBase", () => {
	const at = new URL("http://192.168.1.1:5000/a/desc.xml");
	const control = (services: string, base?: string) => {
		const c = igdControl(description(services, base), at);
		return c && [c.service, c.control.href];
	};
	assert.deepEqual(control(service(IP1, "/c1")), [IP1, "http://192.168.1.1:5000/c1"]);
	assert.deepEqual(control(service(PPP, "/p") + service(IP1, "/c1") + service(IP2, "/c2")), [IP2, "http://192.168.1.1:5000/c2"]);
	assert.deepEqual(control(service(PPP, "ctl?a=1&amp;b=2")), [PPP, "http://192.168.1.1:5000/a/ctl?a=1&b=2"]);
	assert.deepEqual(control(service(IP1, "http://192.168.1.1:49000/c")), [IP1, "http://192.168.1.1:49000/c"]);
	assert.deepEqual(control(service(IP1, "c"), "<URLBase>http://192.168.1.1:80/b/</URLBase>"), [IP1, "http://192.168.1.1/b/c"]);
	assert.deepEqual(control(service(IP1, "/c"), "<URLBase>http://203.0.113.5/</URLBase>"), [IP1, "http://192.168.1.1:5000/c"], "URLBase of another host is ignored");
	for (const bad of ["", "http://203.0.113.5/c", "//203.0.113.5/c", "file:///c", "http://[::1]/c"]) assert.equal(control(service(IP1, bad)), undefined, bad);
	// a comment does not count, a namespace prefix does not disturb
	assert.equal(control(`<!-- ${service(IP1, "/c")} -->`), undefined);
	assert.deepEqual(control(service(IP1, "/c").replace(/<(\/?)/g, "<$1d:")), [IP1, "http://192.168.1.1:5000/c"]);
});

test("reading XML takes linear time", () => {
	const n = IGD_MAX_BODY;
	const t0 = performance.now();
	for (const s of ["<", "<a", "<!--", "<a:", "<service>", "</", "<a ", "&amp", "<a>&"]) xmlTags(s.repeat(Math.floor(n / s.length)));
	assert.ok(performance.now() - t0 < 2000);
});

test("the UDP port of the DHT is forwarded too, but is no address of the node (DU11)", async (t) => {
	const g = await fakeGateway(t);
	const m = start(t, [4100], g.test, [4100]);
	await until("mapped", () => g.of("AddPortMapping").length === 2);
	assert.deepEqual(g.of("AddPortMapping").map((c) => [c.args.NewProtocol, c.args.NewExternalPort]), [["TCP", "4100"], ["UDP", "4100"]]);
	await until("address", () => m.mapped().length === 1);
	assert.deepEqual(texts(m), ["/ip4/203.0.113.2/tcp/4100"]);
	await m.stop();
	assert.deepEqual(g.of("DeletePortMapping").map((c) => [c.args.NewProtocol, c.args.NewExternalPort]), [["TCP", "4100"], ["UDP", "4100"]]);
	// only UDP: forwarded once, not again and again as after a failure
	const only = await fakeGateway(t);
	start(t, [], { ...only.test, retryMs: 20 }, [4101]);
	await until("mapped", () => only.of("AddPortMapping").length === 1);
	await sleep(150);
	assert.equal(only.of("AddPortMapping").length, 1);
});
