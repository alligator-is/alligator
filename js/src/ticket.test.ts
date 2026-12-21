import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { parseTicket, ticketText } from "./ticket.ts";

type Vectors = {
	valid: Array<{ name: string; seed: string; profile: Profile; addrs: string[]; static_ek: boolean; peer_id: string; text: string }>;
	aliases: Array<{ name: string; text: string; is: string }>;
	invalid: Array<{ name: string; text: string }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/ticket.json", import.meta.url), "utf8")) as Vectors;

test("ticket: generate and read vectors, aliases, invalid ones", () => {
	for (const x of v.valid) {
		const id = createIdentity(fromHex(x.seed), x.profile);
		const addrs = x.addrs.map(parseMultiaddr);
		const s = ticketText({ peerId: id.peerId, addrs, ...(x.static_ek ? { staticEk: id.mlkem!.publicKey } : {}) });
		assert.equal(s, x.text, x.name);
		const t = parseTicket(s);
		assert.equal(toHex(t.peerId), x.peer_id);
		assert.deepEqual(t.addrs.map(toHex), addrs.map(toHex));
		assert.equal(t.staticEk !== undefined, x.static_ek);
	}
	for (const x of v.aliases) assert.equal(ticketText(parseTicket(x.text)), x.is, x.name);
	for (const x of v.invalid) assert.throws(() => parseTicket(x.text), (e) => isAlligatorError(e, "ticket"), x.name);
});
