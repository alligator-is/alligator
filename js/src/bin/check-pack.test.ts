import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedInPackage, packResult, REQUIRED_IN_PACKAGE } from "./check-pack.ts";

test("check-pack: only the compiled files, README and licenses belong in the package", () => {
	for (const p of [...REQUIRED_IN_PACKAGE, "package.json", "dist/rpc-calls.js", "dist/bin/node.d.ts"]) assert.ok(allowedInPackage(p), p);
	for (const p of ["src/main.ts", "dist/rpc.test.js", "dist/rpc.test.d.ts", "dist/main.js.map", "dist/../src/main.js", "tsconfig.json", "node.seed", "examples/streams.ts"]) {
		assert.ok(!allowedInPackage(p), p);
	}
});

test("check-pack: reads npm pack --json before and since npm 12", () => {
	const entry = { filename: "alligator-2.0.0.tgz", files: [{ path: "dist/main.js" }] };
	assert.deepEqual(packResult(JSON.stringify([entry])), entry);
	assert.deepEqual(packResult(`> alligator@2.0.0 prepack\n${JSON.stringify({ alligator: entry })}`), entry);
});
