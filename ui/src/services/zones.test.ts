import assert from "node:assert/strict"
import test from "node:test"
import { zoneGroups, ZONES_MAX } from "./zones.ts"

test("zones as typed become groups (ZBB3)", () => {
	assert.deepEqual(zoneGroups(""), [])
	assert.deepEqual(zoneGroups(" ch, eu "), ["zone:ch", "zone:eu"])
	assert.deepEqual(zoneGroups("zone:ch org:sample;ch"), ["zone:ch", "org:sample"], "with a colon as typed, none twice")
	assert.equal(zoneGroups("zürich"), null, "a letter that is not in a group name")
	assert.equal(zoneGroups("a".repeat(130)), null, "too long")
	assert.equal(zoneGroups(Array.from({ length: ZONES_MAX }, (_, i) => `z${i}`).join(","))?.length, ZONES_MAX)
	assert.equal(zoneGroups(Array.from({ length: ZONES_MAX + 1 }, (_, i) => `z${i}`).join(",")), null, "too many")
})
