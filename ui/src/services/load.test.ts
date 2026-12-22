import { test } from "node:test"
import assert from "node:assert/strict"
import { freeText, groupLists, levelOf, loadFromAnswer, needsText, usageOf, usedParts, zonesOf, type LoadInfo } from "./load.ts"

const load = (o: Partial<LoadInfo>): LoadInfo => ({ cpu: null, ram: null, net: null, gpu: null, vram: null, open: 0, max: 64, ...o })

test("used shares from free values, equipment and open calls", () => {
	const used = usedParts(load({ cpu: 30, ram: 4096, net: 512, open: 16 }), { cores: 8, score: 100, ram: 16384, gpus: 0, vram: null, up: 2048 })
	assert.deepEqual(used, { cpu: 0.7, ram: 0.75, net: 0.75, open: 0.25 })
	// without hw no share for RAM and bandwidth
	assert.deepEqual(usedParts(load({ cpu: 100, ram: 4096, net: 512 }), null), { cpu: 0, open: 0 })
	// more free than the equipment (rounded) counts as 0, not below
	assert.equal(usedParts(load({ ram: 17000 }), { cores: null, score: null, ram: 16384, gpus: 0, vram: null, up: null }).ram, 0)
})

test("levels and the bottleneck among important", () => {
	assert.equal(levelOf(0.49), "free")
	assert.equal(levelOf(0.5), "medium")
	assert.equal(levelOf(0.8), "busy")
	const l = load({ cpu: 10, gpu: 80, open: 8 })
	assert.deepEqual(usageOf(l), { used: { cpu: 0.9, gpu: 0.2, open: 0.125 }, worst: "cpu", level: "busy" })
	// only the GPU matters: the CPU is busy, the node is still free
	assert.equal(usageOf(l, null, ["gpu"]).level, "free")
	// open calls always count
	assert.equal(usageOf(load({ gpu: 90, open: 60 }), null, ["gpu"]).worst, "open")
	assert.deepEqual(usageOf(load({ max: 0 })), { used: {} })
})

test("texts and the answer of node.load.get", () => {
	assert.equal(freeText("ram", load({ ram: 3200 })), "3.1 GB")
	assert.equal(freeText("net", load({ net: 700 })), "700 KB/s")
	assert.equal(freeText("cpu", load({})), "–")
	assert.equal(freeText("open", load({ open: 2 })), "2/64")
	const r = loadFromAnswer({ cpu: 50, open: 1, max: 64, hw: { cpu: { cores: 8, score: 120 }, ram: 16384, gpu: [{ vram: 8192, score: 100, api: [] }], net: { up: 1000, down: 5000 } } })
	assert.deepEqual(r, {
		load: { cpu: 50, ram: null, net: null, gpu: null, vram: null, open: 1, max: 64 },
		hw: { cores: 8, score: 120, ram: 16384, gpus: 1, vram: 8192, up: 1000 },
	})
	assert.equal(loadFromAnswer({ cpu: 50 }), undefined)
	assert.equal(loadFromAnswer(null), undefined)
	assert.equal(loadFromAnswer({ open: 0, max: 8 })?.hw, null)
})

test("needs from the own JSON and the toggles", () => {
	assert.equal(needsText("", []), undefined)
	assert.equal(needsText("", ["gpu"]), '{"important":["gpu"]}')
	assert.equal(needsText('{"must": {"ram": 4096}}', []), '{"must":{"ram":4096}}')
	// the toggles win over important in the JSON
	assert.equal(needsText('{"important": ["cpu"]}', ["net"]), '{"important":["net"]}')
	assert.equal(needsText("[1]", []), null)
	assert.equal(needsText("{nope", ["cpu"]), null)
})

test("groups and zones in the needs (4e.6)", () => {
	assert.deepEqual(groupLists(""), [])
	assert.deepEqual(groupLists(" zone:ch, zone:li ; org:klinik-nord "), [["zone:ch", "zone:li"], ["org:klinik-nord"]])
	assert.equal(groupLists("zone ch"), null, "space in a name")
	assert.equal(groupLists("a;b;c;d;e;f;g;h;i"), null, "9 lists")
	assert.equal(groupLists(Array.from({ length: 17 }, (_, i) => `g${i}`).join(",")), null, "17 names")
	assert.equal(needsText("", [], "zone:ch, zone:li"), '{"must":{"groups":[["zone:ch","zone:li"]]}}')
	assert.equal(needsText('{"must": {"ram": 4096}}', [], "zone:ch", "zone:eu"), '{"must":{"ram":4096,"groups":[["zone:ch"]]},"should":{"groups":[["zone:eu"]]}}')
	assert.equal(needsText("", [], "zone ch"), null)
	assert.deepEqual(zonesOf(["org:x", "zone:ch", "zone:eu"]), ["ch", "eu"])
	assert.deepEqual(zonesOf(undefined), [])
})

test("load: GPU memory as its own part, counted where the GPU counts", () => {
	const hw = { cores: 8, score: 100, ram: 16384, gpus: 1, vram: 8192, up: 2048 }
	const l = load({ gpu: 60, vram: 1024 })
	assert.equal(usedParts(l, hw).vram, 0.88)
	assert.equal(freeText("vram", l), "1.0 GB")
	assert.equal(usageOf(l, hw, ["gpu"]).worst, "vram")
	assert.equal(usageOf(l, hw, ["cpu"]).worst, "open")
})
