import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { newCallState, STREAM_REFILL, STREAM_WINDOW, stepCall, type AppEvent, type CallEvent } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { frameValue } from "./frames.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/call-states.json", import.meta.url), "utf8"));

function event(name: string, arg: unknown): CallEvent {
	switch (name) {
		case "send_item":
		case "recv_item":
			return { type: name, value: arg as Value };
		case "recv_done":
		case "finish":
			return { type: name, value: arg as Value };
		case "recv_credit":
		case "widen":
			return { type: name, n: arg as number };
		case "recv_error":
		case "fail":
			return { type: name, code: arg as number };
		default:
			return { type: name } as CallEvent;
	}
}

function appJson(a: AppEvent | undefined): unknown {
	if (!a) return null;
	switch (a.type) {
		case "item":
			return ["item", a.value];
		case "result":
			return ["result", a.value ?? null];
		case "error":
			return ["error", a.code];
		default:
			return [a.type];
	}
}

test("state machine against vectors/call-states.json", () => {
	assert.equal(v.window, STREAM_WINDOW);
	assert.equal(v.refill, STREAM_REFILL);
	assert.ok(v.cases.length > 0);
	for (const c of v.cases) {
		let s = newCallState(c.role === "callee", c.kind, v.id);
		c.steps.forEach((st: any, i: number) => {
			const [next, r] = stepCall(s, event(st.event, st.arg));
			s = next;
			const got = { send: r.send.map(frameValue), app: appJson(r.app), local: r.local ?? null, state: s.phase, out: s.out, in: s.in };
			const want = { send: st.send, app: st.app, local: st.local, state: st.state, out: st.out, in: st.in };
			assert.deepEqual(got, want, `${c.name}, step ${i + 1} (${st.event})`);
		});
	}
});
