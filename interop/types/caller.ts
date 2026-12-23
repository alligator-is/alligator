// Calls two services through the files of `alligator types --lang ts`, for interop/types.ts:
// node caller.ts <node.json> <peer of greeter> <address> <peer of forms> <address>
import assert from "node:assert/strict"
import { parseMultiaddr, parsePeerIdText, runNode } from "alligator"
import * as forms from "./forms.ts"
import * as greeter from "./greeter.ts"

const [file, greeterPeer, greeterAddr, formsPeer, formsAddr] = process.argv.slice(2) as [string, string, string, string, string]
const node = await runNode(file)

let peer = parsePeerIdText(greeterPeer)
let at = { addrs: [parseMultiaddr(greeterAddr)] }
const answer: string = await greeter.hello(node, peer, "Anna", at)
assert.equal(answer, "Hello, Anna!")
const count = await greeter.count(node, peer, 3, at)
const seen: Array<number | bigint> = []
for await (const n of count) seen.push(n)
assert.deepEqual(seen, [1, 2, 3])
const counted: string = await count.result
assert.equal(counted, "3 counted")

peer = parsePeerIdText(formsPeer)
at = { addrs: [parseMultiaddr(formsAddr)] }
const point = { x: 1, y: -2.5, label: "p" }
const value: forms.AllValue = {
	str: "größe",
	bytes: Uint8Array.of(0, 255),
	int: -(2n ** 63n),
	uint: 2n ** 64n - 1n,
	small: 255,
	float: 2,
	bool: true,
	null: null,
	any: [1, "x", null],
	"peer-id": node.peerId,
	list: [point, { x: 0.5, y: 0 }],
	grid: [[1], [], [-2, 3]],
	map: new Map<string | number, number>([["a", 1], [-7, 2]]),
	color: "dark blue",
	level: 2,
	pair: ["p", true],
	maybe: null,
	"maybe-point": point,
	"maybe-list": ["a"],
	shape: [point],
	empty: {},
	"opt-shape": 1.5,
	"opt-str": undefined,
	"a-b": 1,
	"a.b": 2,
	type: "t",
	self: "s",
	"…": "…",
	["__proto__"]: "own",
}
const { "opt-str": _, ...sent } = value
assert.deepEqual(await forms.all(node, peer, value, at), sent)
assert.deepEqual(await forms.optional(node, peer, "a", undefined, undefined, undefined, at), ["a"])
assert.equal((await forms.optional(node, peer, "a", 2, point, undefined, at)).length, 3)
assert.equal(await forms.sum(node, peer, 1, [2, { x: 3.5, y: 0 }], at), 6.5)

const chat = await forms.chat(node, peer, at)
await chat.send(point)
await chat.send({ x: 7, y: 8 })
await chat.close()
const items: forms.ChatItem[] = []
for await (const i of chat) items.push(i)
assert.deepEqual(items, [[1, point], [2, { x: 7, y: 8 }]])
await chat.result

await forms.note(node, peer, "keep", at)
for (let i = 0; i < 100 && (await forms.noted(node, peer, at)) !== "keep"; i++) await new Promise((r) => setTimeout(r, 50))
assert.equal(await forms.noted(node, peer, at), "keep")
assert.equal(await forms.unknown(node, peer, [1, "x"], at), 2)
await forms.delete_(node, peer, "a", "b", at)
assert.equal(await forms.heldFor(node, peer, at), "held-for")
assert.equal(await forms.heldFor_19(node, peer, at), "heldFor")

const fails = async (p: Promise<unknown>) => assert.rejects(p, (e: Error) => ((message = e.message), true))
let message = ""
// only the end can be left out: in between goes null, and here the node wants a number
await fails(forms.optional(node, peer, "a", undefined, point, undefined, at))
assert.match(message, /args\[1\]: type/)
// no right covers such a name (SPEC 8.3), but it is a function
await fails(forms.method20(node, peer, at))
assert.match(message, /403/)
await fails(forms.wrong(node, peer, at))
assert.match(message, /result\.n: type/)
const wrong = await forms.wrongItems(node, peer, at)
await fails((async () => { for await (const n of wrong) assert.equal(n, 1) })())
assert.match(message, /item: type/)
// what the types already forbid, the node refuses as well
// @ts-expect-error not a text
await fails(greeter.hello(node, parsePeerIdText(greeterPeer), 42, { addrs: [parseMultiaddr(greeterAddr)] }))
assert.match(message, /400|schema|type/)

console.log("ok")
await node.close()
process.exit(0)
