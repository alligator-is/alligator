/**
 * A byte stream shaped like the few parts of a Node socket that secure.ts and rpc.ts use
 * (`write`, `end`, `destroy`, `pause`/`resume`/`isPaused`, events `data`, `end`, `close`,
 * `error`), without Node (WS21). The browser builds its WebSocket and relayed streams on it.
 */
import type { Socket } from "node:net";

type Listener = (...args: never[]) => void;

/** What the stream below does when the transport writes, ends, destroys, pauses or resumes. */
export type ByteSocketHooks = {
	/** `written` says that the stream below has taken the bytes. */
	write: (chunk: Uint8Array, written: () => void) => void;
	/** Gentle end: own end sent, still reading. */
	end: () => void;
	/** Hard end: nothing more in either direction. */
	destroy: () => void;
	pause?: () => void;
	resume?: () => void;
};

/** The socket and the functions with which the stream below feeds it. */
export type ByteSocket = {
	socket: Socket;
	/** Bytes from the other side. */
	push: (chunk: Uint8Array) => void;
	/** The other side ended (`end`, then `close`). */
	pushEnd: () => void;
	/** Error below (`error`, then `close`). */
	fail: (e: Error) => void;
};

export function byteSocket(h: ByteSocketHooks): ByteSocket {
	const listeners = new Map<string, Array<{ f: Listener; once: boolean }>>();
	let paused = false;
	let ended = false;
	let closed = false;
	const emit = (ev: string, ...args: unknown[]) => {
		for (const l of [...(listeners.get(ev) ?? [])]) {
			if (l.once) off(ev, l.f);
			(l.f as (...a: unknown[]) => void)(...args);
		}
	};
	const off = (ev: string, f: Listener) => {
		const ls = listeners.get(ev);
		const i = ls?.findIndex((l) => l.f === f) ?? -1;
		if (ls && i >= 0) ls.splice(i, 1);
	};
	const add = (ev: string, f: Listener, once: boolean) => {
		listeners.set(ev, [...(listeners.get(ev) ?? []), { f, once }]);
	};
	const close = () => {
		if (closed) return;
		closed = true;
		queueMicrotask(() => emit("close"));
	};
	const s = {
		remoteAddress: undefined as string | undefined,
		on(ev: string, f: Listener) {
			add(ev, f, false);
			return s;
		},
		once(ev: string, f: Listener) {
			add(ev, f, true);
			return s;
		},
		off(ev: string, f: Listener) {
			off(ev, f);
			return s;
		},
		removeListener(ev: string, f: Listener) {
			off(ev, f);
			return s;
		},
		write(chunk: Uint8Array, written?: () => void) {
			if (!closed && !ended) h.write(chunk, () => written?.());
			return true;
		},
		end() {
			if (closed || ended) return s;
			ended = true;
			h.end();
			return s;
		},
		destroy() {
			if (closed) return s;
			h.destroy();
			close();
			return s;
		},
		pause() {
			paused = true;
			h.pause?.();
			return s;
		},
		resume() {
			paused = false;
			h.resume?.();
			return s;
		},
		isPaused: () => paused,
		// no TCP below
		setNoDelay: () => s,
		setKeepAlive: () => s,
	};
	return {
		socket: s as unknown as Socket,
		push: (chunk) => {
			if (!closed) emit("data", chunk);
		},
		pushEnd: () => {
			if (closed) return;
			emit("end");
			close();
		},
		fail: (e) => {
			if (closed) return;
			emit("error", e);
			close();
		},
	};
}
