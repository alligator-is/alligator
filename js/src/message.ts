/**
 * Message transports (SPEC 3, 3.1): a transport that carries whole Noise messages
 * (WebSocket, later WebTransport) is shaped like the byte streams of the other transports.
 * Towards handshake and call layer every message gets its 2-byte length again, only inside
 * the process, never on the wire. So handshake, backpressure, half-close and limits stay
 * the same for every transport (PLANUNG WS.1). Like `relaySocket` (12.3).
 */
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { dropBytes, newByteQueue, peekBytes, pushBytes, queuedBytes } from "./bytes.ts";
import { alligatorError } from "./errors.ts";
import { MAX_NOISE_MESSAGE } from "./transport.ts";

/** What the message transport reports to the adapter. */
export type MessageEvents = {
	/** One whole message has arrived. */
	message: (msg: Uint8Array) => void;
	/** The other side has ended its direction (no more messages). */
	end: () => void;
	/** The transport has failed or was closed hard. */
	error: (e: Error) => void;
};

/** The sending side of a message transport. */
export type MessageLink = {
	/** Sends one message of 1 to 65535 bytes; the promise ends when more may be sent. */
	send: (msg: Uint8Array) => void | Promise<void>;
	/** Ends the own direction; messages of the other side still arrive. */
	end: () => void | Promise<void>;
	/** Ends everything at once. */
	destroy: () => void;
	/** Backpressure: stop delivering messages until `resume`. */
	pause: () => void;
	resume: () => void;
};

/** Address of the other side as a socket shows it (undefined without IP). */
export type MessageAddress = { localAddress?: string; remoteAddress?: string; remotePort?: number; remoteFamily?: string };

function lengthError(): Error {
	return alligatorError("connection", "connection error");
}

/**
 * Shapes a message transport like a socket with 2-byte lengths. `open` gets the events
 * and returns the link; it is called once, right away.
 */
export function messageSocket(open: (ev: MessageEvents) => MessageLink, address: MessageAddress = {}): Socket {
	const pending = newByteQueue(); // written bytes of an incomplete length-prefixed message
	let link: MessageLink | undefined;
	const d = new Duplex({
		allowHalfOpen: true,
		read() {
			link?.resume();
		},
		write(chunk: Buffer, _enc, cb) {
			pushBytes(pending, chunk);
			const out: Uint8Array[] = [];
			while (queuedBytes(pending) >= 2) {
				const p = peekBytes(pending);
				const n = (p[0]! << 8) | p[1]!;
				if (n === 0) return cb(lengthError());
				if (p.length < 2 + n) break;
				out.push(new Uint8Array(p.subarray(2, 2 + n)));
				dropBytes(pending, 2 + n);
			}
			(async () => {
				for (const m of out) await link!.send(m);
			})().then(() => cb(), cb);
		},
		final(cb) {
			if (queuedBytes(pending)) return cb(lengthError());
			Promise.resolve(link!.end()).then(() => cb(), cb);
		},
		destroy(err, cb) {
			link?.destroy();
			cb(err);
		},
	});
	link = open({
		message(msg) {
			if (d.destroyed) return;
			if (msg.length === 0 || msg.length > MAX_NOISE_MESSAGE) return void d.destroy(lengthError());
			const b = Buffer.allocUnsafe(2 + msg.length);
			b.writeUInt16BE(msg.length, 0);
			b.set(msg, 2);
			if (!d.push(b)) link?.pause();
		},
		end() {
			if (!d.destroyed) d.push(null);
		},
		error(e) {
			d.destroy(e);
		},
	});
	// no TCP directly below: the transport sets delay and keepalive itself (3.1)
	Object.assign(d, { messages: true, setNoDelay: () => d, setKeepAlive: () => d, ...address });
	return d as unknown as Socket;
}

/** Whether a socket carries messages (`messageSocket`), i.e. is a WebSocket. */
export function isMessageSocket(s: Socket): boolean {
	return (s as Socket & { messages?: boolean }).messages === true;
}
