/** Texts of `$describe` in several languages (SPEC 7.2, PLANUNG MB2 to MB7) against vectors/schema.json. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fromHex } from "./bytes.ts";
import { decodeValue, type Value } from "./cbor.ts";
import { describeLang, descriptionsIn, pickText } from "./describe-text.ts";
import { createIdentity } from "./identity.ts";
import { METHOD } from "./manifest.ts";
import { serveNode } from "./limits.ts";
import { closeRpc, createService, describe, describeIn, invoke, isCallError, sameValue, serveRpc } from "./rpc.ts";
import { connectHello } from "./transport.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/schema.json", import.meta.url), "utf8")) as {
	texts: Array<{ name: string; text: Value; lang: string; pick: string }>;
	answers: Array<{ name: string; methods: { [name: string]: { [key: string]: Value } }; lang: string; answer: Value }>;
	asks: Array<{ name: string; args: string; lang: string | null }>;
};

/** The same value with `Map` instead of objects, as a program may give it. */
function withMaps(x: Value): Value {
	if (Array.isArray(x)) return x.map(withMaps);
	return x !== null && typeof x === "object" ? new Map(Object.entries(x).map(([k, y]) => [k, withMaps(y as Value)])) : x;
}

test("vectors: the text for a language, and the answer of $describe", () => {
	assert.ok(v.texts.length > 20 && v.answers.length > 3 && v.asks.length > 9);
	for (const x of v.texts) {
		assert.equal(pickText(x.text, x.lang), x.pick, x.name);
		assert.equal(pickText(withMaps(x.text), x.lang), x.pick, x.name);
	}
	for (const x of v.answers) {
		const before = JSON.stringify(x.methods);
		assert.ok(sameValue(descriptionsIn(x.methods, x.lang), x.answer), x.name);
		assert.ok(sameValue(descriptionsIn(withMaps(x.methods), x.lang), x.answer), x.name);
		assert.equal(JSON.stringify(x.methods), before, "the descriptions of the service stay as they are");
	}
	assert.equal(pickText(5), undefined);
	assert.equal(pickText({}, "de"), undefined);
});

test("vectors: arguments of $describe", () => {
	for (const x of v.asks) assert.equal(describeLang(decodeValue(fromHex(x.args)) as Value[]) ?? null, x.lang, x.name);
});

test("$describe over a connection: language, standard text and 400", async (t) => {
	const seed = (b: number) => new Uint8Array(32).fill(b);
	const { methods, answer } = v.answers.find((x) => x.lang === "de-CH")!;
	const service = createService(Object.entries(methods).map(([name, d], i) => ({ name, id: 8 + i, ...("input" in d ? { kind: 3, stream: () => null } : { handler: () => null }), describe: d })));
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 } });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const sc = await connectHello({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }, { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId }, { features: 0n, tokenRefs: [] });
	const c = serveRpc(sc, undefined, {});
	t.after(() => {
		closeRpc(c);
		server.close();
	});
	const standard = v.answers.find((x) => x.lang === "")!.answer;
	assert.ok(sameValue(await describe(c), standard));
	assert.ok(sameValue(await describeIn(c, "de"), answer));
	for (const lang of ["", "en", "EN", "pt"]) assert.ok(sameValue(await describeIn(c, lang), standard), lang);
	for (const x of v.asks) {
		const code = await invoke(c, METHOD.describe, decodeValue(fromHex(x.args)) as Value[]).then(() => null, (e) => (isCallError(e) ? e.callCode : e));
		assert.equal(code, x.lang === null ? 400 : null, x.name);
	}
	// too long a language is refused like any by an older node: then the standard texts
	assert.ok(sameValue(await describeIn(c, "x".repeat(36)), standard));
});
