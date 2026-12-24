/**
 * `mainline.cache` in the node folder (SPEC 2.5, 11.4, PLANUNG DH23): the nodes of the Mainline DHT
 * that answered last, as start contacts after a restart. Rules and form are those of `dht.cache`
 * (`dht-cache.ts`), with the ID of the node instead of a peer ID and only IPv4. Same in Go
 * (`mainline_cache.go`) and Rust (`mainline_cache.rs`), checked with vectors/mainline.json.
 */
import { readFileSync } from "node:fs";
import { decodeValue, isUint } from "./cbor.ts";
import { type DhtCached, dhtCacheMerge } from "./dht-cache.ts";
import { MAINLINE_ID_LENGTH } from "./mainline-message.ts";

/** Reads `[* [id, ip, port, seen]]` (written by `encodeDhtCache`, the ID in `peerId`); throws for anything else. */
export function decodeMainlineCache(b: Uint8Array): DhtCached[] {
	const bad = () => new Error("invalid mainline.cache");
	const v = decodeValue(b);
	if (!Array.isArray(v)) throw bad();
	return v.map((x) => {
		if (!Array.isArray(x) || x.length !== 4) throw bad();
		const [id, ip, port, seen] = x;
		if (!(id instanceof Uint8Array) || id.length !== MAINLINE_ID_LENGTH || !(ip instanceof Uint8Array) || ip.length !== 4) throw bad();
		if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535 || !isUint(seen)) throw bad();
		return { peerId: id, ip, port, seen };
	});
}

/** Reads the file; missing or broken = no contacts. */
export function loadMainlineCache(file: string, nowMs: number): DhtCached[] {
	try {
		return dhtCacheMerge([], decodeMainlineCache(new Uint8Array(readFileSync(file))), nowMs);
	} catch {
		return [];
	}
}
