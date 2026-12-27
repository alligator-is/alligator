/**
 * HTTP requests of the node itself (pkarr relays, 2): one request per connection, no other URL
 * followed. The proxy is the one of its other connections (3.1): `http://` goes to it with the whole
 * URL, `https://` through a tunnel (`CONNECT`). Same as `rust/src/http.rs` and `go/pkarr_relay.go`.
 */
import { type IncomingMessage, request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { concatBytes } from "./bytes.ts";
import { connectProxy, proxyFor, type ProxySetting } from "./proxy.ts";
import { HANDSHAKE_TIMEOUT_MS } from "./transport.ts";

/** Settings of `httpFetch`. */
export type HttpOptions = {
	body?: Uint8Array;
	/** Largest body of the answer. */
	max: number;
	/** Deadline and cancellation of the whole request. */
	signal: AbortSignal;
	/** `proxy` from node.json; default: from the environment. */
	proxy?: ProxySetting;
};

/** One request; `body` is missing if the answer has more than `max` bytes. */
export async function httpFetch(method: string, url: string, o: HttpOptions): Promise<{ status: number; body?: Uint8Array }> {
	try {
		const r = await send(method, new URL(url), o);
		const parts: Uint8Array[] = [];
		let n = 0;
		for await (const part of r as AsyncIterable<Uint8Array>) {
			if ((n += part.length) > o.max) return { status: r.statusCode! }; // leaving the loop ends the connection
			parts.push(part);
		}
		return { status: r.statusCode!, body: concatBytes(...parts) };
	} catch (e) {
		throw o.signal.aborted ? o.signal.reason : e;
	}
}

async function send(method: string, u: URL, o: HttpOptions): Promise<IncomingMessage> {
	const tls = u.protocol === "https:";
	const host = u.hostname.replace(/^\[|\]$/g, "");
	const port = u.port ? Number(u.port) : tls ? 443 : 80;
	const via = proxyFor(o.proxy, host, port, !tls);
	const opts: RequestOptions = { method, signal: o.signal, agent: false, headers: { host: u.host, ...(o.body ? { "content-length": o.body.length } : {}) } };
	let target: RequestOptions = { host, port, path: u.pathname + u.search };
	if (via && !tls) {
		const p = new URL(`http://${via}`);
		target = { host: p.hostname.replace(/^\[|\]$/g, ""), port: p.port || 80, path: u.origin + u.pathname + u.search };
	} else if (via) {
		const socket = await connectProxy(via, host, port, HANDSHAKE_TIMEOUT_MS, o.signal);
		// without an agent the request takes this connection
		target = { ...target, agent: undefined, createConnection: () => tlsConnect({ socket, host, ...(isIP(host) ? {} : { servername: host }), ALPNProtocols: ["http/1.1"] }) };
	}
	return new Promise((resolve, reject) => {
		const req = (tls ? httpsRequest : httpRequest)({ ...opts, ...target }, resolve);
		req.on("error", reject);
		req.end(o.body);
	});
}
