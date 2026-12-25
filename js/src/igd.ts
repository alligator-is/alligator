/**
 * UPnP-IGD without a library (SPEC 12.2, PLANUNG 67 step 4b.6, D7): only what port mapping needs.
 *
 * - Search per SSDP: M-SEARCH to 239.255.255.250:1900 from every private IPv4 address of this
 *   machine, for Internet Gateway Devices v1 and v2 and their WAN connection services.
 * - The device description names the control URL; the requests are SOAP over HTTP/1.1. No general
 *   XML parser: `xmlTags` reads the few elements needed.
 * - Every answer comes from the local network and is not trusted: time and size are limited, the
 *   URLs of the description and of the control must name the private address that answered,
 *   redirects are not followed. A bad answer counts as none.
 */
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { request } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { addrScope, type AddrScope } from "./lookup.ts";
import { parseMultiaddr } from "./multiaddr.ts";

/** IPv4 multicast group of SSDP (UPnP Device Architecture 1.1). */
export const SSDP_GROUP = "239.255.255.250";
/** UDP port of SSDP. */
export const SSDP_PORT = 1900;
/** Longest answer to a search that is read. */
export const SSDP_MAX_MESSAGE = 2048;
/** The search goes out this often, once per second (UDP may lose it). */
export const SSDP_SENDS = 3;
/** At most this many device descriptions are fetched per search, and per address that answered. */
export const IGD_MAX_LOCATIONS = 16;
export const IGD_MAX_LOCATIONS_PER_HOST = 4;
/** Largest body of an HTTP response that is read. */
export const IGD_MAX_BODY = 64 * 1024;

/** The services that forward ports, best first (as in Go). */
export const IGD_SERVICES = ["urn:schemas-upnp-org:service:WANIPConnection:2", "urn:schemas-upnp-org:service:WANIPConnection:1", "urn:schemas-upnp-org:service:WANPPPConnection:1"] as const;
const SEARCH_TARGETS: readonly string[] = ["urn:schemas-upnp-org:device:InternetGatewayDevice:2", "urn:schemas-upnp-org:device:InternetGatewayDevice:1", ...IGD_SERVICES];

/** A gateway: where its WAN connection service takes requests, the type of that service and the own IPv4 address towards it. */
export type IgdGateway = { control: URL; service: string; local: string };

/** Where to search. Testing only: other own addresses than the private ones, another target than the multicast group. */
export type IgdSearch = { locals?: string[]; to?: { host: string; port: number } };

const ipScope = (ip: string): AddrScope => addrScope(parseMultiaddr(`/ip4/${ip}/tcp/1`));

// ---------- Reading (untrusted input) ----------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** A start tag with the text directly after it, or an end tag; names without namespace prefix. */
export type XmlTag = { name: string; end: boolean; text: string };

/** The tags of an XML document in order, without comments; time grows only linearly with the length. */
export function xmlTags(xml: string): XmlTag[] {
	const out: XmlTag[] = [];
	for (let i = xml.indexOf("<"); i >= 0; i = xml.indexOf("<", i)) {
		const comment = xml.startsWith("<!--", i);
		const close = xml.indexOf(comment ? "-->" : ">", i);
		if (close < 0) break;
		const m = comment ? null : /^(\/?)(?:[^\s:/]+:)?([^\s:/]+)/.exec(xml.slice(i + 1, close));
		i = close + 1;
		if (!m) continue;
		const next = xml.indexOf("<", i);
		const text = xml.slice(i, next < 0 ? undefined : next).trim();
		out.push({ name: m[2]!, end: m[1] === "/", text: text.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENTITIES[e]!) });
	}
	return out;
}

/** An http URL without user and password whose host is the IPv4 address `host`; relative ones against `base`. */
function urlAt(text: string, host: string, base?: URL): URL | undefined {
	if (text === "" || !URL.canParse(text, base)) return undefined;
	const u = new URL(text, base);
	return u.protocol === "http:" && u.hostname === host && u.port !== "0" && !u.username && !u.password ? u : undefined;
}

/**
 * The URL of the device description from an answer to the search, `undefined` if it does not
 * count: not 200, another search target, longer than 2048 bytes, or the URL names another host
 * than `from`. `from` must be private or link-local, loopback only for a search over loopback.
 */
export function ssdpLocation(answer: string, from: string, viaLoopback: boolean): URL | undefined {
	if (answer.length > SSDP_MAX_MESSAGE || !isIPv4(from) || ipScope(from) !== (viaLoopback ? "loopback" : "lan")) return undefined;
	const [status, ...lines] = answer.split(/\r?\n/);
	if (!/^HTTP\/1\.[01] 200(?: |$)/.test(status!)) return undefined;
	const header = (name: string) => lines.find((l) => l.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? "";
	return SEARCH_TARGETS.includes(header("st")) ? urlAt(header("location"), from) : undefined;
}

/**
 * The best WAN connection service of a device description and its control URL, which must stay
 * on the host of the description (`URLBase` counts only there, too).
 */
export function igdControl(description: string, location: URL): { control: URL; service: string } | undefined {
	const found = new Map<string, string>();
	let base = location;
	let service: { type?: string; control?: string } | undefined;
	for (const t of xmlTags(description)) {
		if (t.name === "service") {
			if (t.end && service?.type && service.control && !found.has(service.type)) found.set(service.type, service.control);
			service = t.end ? undefined : {};
		} else if (t.end) continue;
		else if (service && t.name === "serviceType") service.type = t.text;
		else if (service && t.name === "controlURL") service.control = t.text;
		else if (!service && t.name === "URLBase") base = urlAt(t.text, location.hostname) ?? base;
	}
	for (const type of IGD_SERVICES) {
		const control = urlAt(found.get(type) ?? "", location.hostname, base);
		if (control) return { control, service: type };
	}
	return undefined;
}

// ---------- Network ----------

type HttpAnswer = { status: number; text: string };

/** One HTTP request from the own address `local`: no redirects, no proxy, at most 64 KiB. */
function httpFetch(url: URL, local: string, signal: AbortSignal, post?: { action: string; body: string }): Promise<HttpAnswer> {
	return new Promise((resolve, reject) => {
		const headers = post ? { "Content-Type": 'text/xml; charset="utf-8"', "Content-Length": Buffer.byteLength(post.body), SOAPAction: `"${post.action}"` } : {};
		const req = request(url, { method: post ? "POST" : "GET", headers, agent: false, localAddress: local, maxHeaderSize: 8192, signal }, (res) => {
			const parts: Buffer[] = [];
			let size = 0;
			res.on("data", (b: Buffer) => {
				size += b.length;
				if (size > IGD_MAX_BODY) res.destroy(new Error(`answer longer than ${IGD_MAX_BODY} bytes`));
				else parts.push(b);
			});
			res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") }));
			res.on("error", reject);
		});
		req.on("error", reject);
		req.end(post?.body);
	});
}

/** Own private or link-local IPv4 addresses: the networks in which a home router can be. */
function privateIps(): string[] {
	const all = Object.values(networkInterfaces()).flatMap((l) => l ?? []);
	return all.filter((a) => a.family === "IPv4" && !a.internal && ipScope(a.address) === "lan").map((a) => a.address);
}

const searchMessage = (target: string) => `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_GROUP}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${target}\r\n\r\n`;

/**
 * Searches a gateway until `signal` ends: the first one whose description has a WAN connection
 * service wins. `undefined` without one; never rejects.
 */
export function findIgd(signal: AbortSignal, o: IgdSearch = {}): Promise<IgdGateway | undefined> {
	const to = o.to ?? { host: SSDP_GROUP, port: SSDP_PORT };
	const locals = o.locals ?? privateIps();
	return new Promise((resolve) => {
		if (signal.aborted || locals.length === 0) return resolve(undefined);
		const found = new AbortController();
		const fetches = AbortSignal.any([signal, found.signal]);
		const seen = new Set<string>();
		const perHost = new Map<string, number>();
		const sockets = new Set<Socket>();
		const drop = (s: Socket) => {
			if (sockets.delete(s)) s.close();
		};
		const send = (s: Socket) => {
			for (const t of SEARCH_TARGETS) s.send(searchMessage(t), to.port, to.host, () => {});
		};
		const done = (g?: IgdGateway) => {
			clearInterval(again);
			signal.removeEventListener("abort", stop);
			for (const s of [...sockets]) drop(s);
			found.abort();
			resolve(g);
		};
		const stop = () => done();
		const take = async (msg: Buffer, from: RemoteInfo, local: string) => {
			const location = ssdpLocation(msg.toString("latin1"), from.address, ipScope(local) === "loopback");
			const count = perHost.get(from.address) ?? 0;
			if (!location || seen.has(location.href) || seen.size >= IGD_MAX_LOCATIONS || count >= IGD_MAX_LOCATIONS_PER_HOST) return;
			seen.add(location.href);
			perHost.set(from.address, count + 1);
			const r = await httpFetch(location, local, fetches);
			const c = r.status === 200 ? igdControl(r.text, location) : undefined;
			if (c && !fetches.aborted) done({ ...c, local });
		};
		let sent = 1;
		const again = setInterval(() => {
			if (++sent > SSDP_SENDS) clearInterval(again);
			else sockets.forEach(send);
		}, 1000);
		signal.addEventListener("abort", stop, { once: true });
		for (const local of locals) {
			const s = createSocket("udp4");
			sockets.add(s);
			s.on("error", () => drop(s)); // e.g. the address is gone: the others go on
			s.on("message", (msg, from) => void take(msg, from, local).catch(() => {}));
			s.bind(0, local, () => {
				if (!sockets.has(s)) return;
				try {
					if (!o.to) s.setMulticastInterface(local);
				} catch {
					return drop(s);
				}
				send(s);
			});
		}
	});
}

/** One SOAP request; `undefined` if the gateway refused it. Rejects without a complete answer. */
async function soapCall(g: IgdGateway, action: string, args: [string, string | number][], signal: AbortSignal): Promise<XmlTag[] | undefined> {
	const fields = args.map(([k, v]) => `<${k}>${v}</${k}>`).join("");
	const body = `<?xml version="1.0"?>\r\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${g.service}">${fields}</u:${action}></s:Body></s:Envelope>\r\n`;
	const r = await httpFetch(g.control, g.local, signal, { action: `${g.service}#${action}`, body });
	const tags = r.status === 200 ? xmlTags(r.text) : [];
	return tags.some((t) => t.name === `${action}Response`) ? tags : undefined;
}

/**
 * The external IPv4 address, `undefined` if the gateway names none that can be one (0.0.0.0
 * without a connection, loopback, multicast, not an IPv4 address). Rejects without an answer.
 */
export async function igdExternalIp(g: IgdGateway, signal: AbortSignal): Promise<string | undefined> {
	const text = (await soapCall(g, "GetExternalIPAddress", [], signal))?.find((t) => !t.end && t.name === "NewExternalIPAddress")?.text;
	const ip = text?.replace(/^::ffff:/i, "") ?? "";
	return isIPv4(ip) && ["public", "lan"].includes(ipScope(ip)) ? ip : undefined;
}

/** What a forwarding carries. */
export type IgdProtocol = "TCP" | "UDP";

/** Asks for a forwarding of `port` to the same port of the own address; `false` if refused. Rejects without an answer. */
export async function igdAddPort(g: IgdGateway, protocol: IgdProtocol, port: number, leaseS: number, description: string, signal: AbortSignal): Promise<boolean> {
	const args: [string, string | number][] = [
		["NewRemoteHost", ""],
		["NewExternalPort", port],
		["NewProtocol", protocol],
		["NewInternalPort", port],
		["NewInternalClient", g.local],
		["NewEnabled", 1],
		["NewPortMappingDescription", description],
		["NewLeaseDuration", leaseS],
	];
	return (await soapCall(g, "AddPortMapping", args, signal)) !== undefined;
}

/** Deletes the forwarding of `port`; `false` if refused. Rejects without an answer. */
export async function igdDeletePort(g: IgdGateway, protocol: IgdProtocol, port: number, signal: AbortSignal): Promise<boolean> {
	const args: [string, string | number][] = [
		["NewRemoteHost", ""],
		["NewExternalPort", port],
		["NewProtocol", protocol],
	];
	return (await soapCall(g, "DeletePortMapping", args, signal)) !== undefined;
}
