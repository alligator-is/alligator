// The methods of this service. Add your own here.
import { setTimeout as sleep } from "node:timers/promises"
import { KIND, type ServiceMethod } from "alligator"

// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
// The node checks every call against `args` before the handler runs.
export const methods: ServiceMethod[] = [
	{
		// A call: one answer per call.
		name: "my-service.hello",
		id: 8,
		describe: {
			// one text for all, or one per language; without a match the caller gets "en"
			desc: { en: "greets", de: "begrüßt" },
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "str" },
		},
		handler: (c) => `Hello, ${c.args[0]}!`,
	},
	{
		// A stream: many items, then a result.
		name: "my-service.count",
		id: 9,
		kind: KIND.output,
		describe: {
			desc: "counts from 1 to n",
			args: { t: "tuple", elems: [{ t: "uint" }] },
			item: { t: "uint" },
			result: { t: "str" },
		},
		stream: async (c, _input, output) => {
			const n = Number(c.args[0])
			for (let i = 1; i <= n; i++) await output(i)
			return `${n} counted`
		},
	},
	{
		// Fast: only the newest item counts, as with a movement. Over QUIC (Rust, Go) a lost one is not
		// sent again. What has to arrive belongs in the result, here the points.
		name: "my-service.play",
		id: 10,
		kind: KIND.output,
		describe: {
			desc: "a ball moves n steps; the result is the points",
			delivery: "fast",
			args: { t: "tuple", elems: [{ t: "uint" }] },
			item: { t: "tuple", elems: [{ t: "uint" }, { t: "uint" }] },
			result: { t: "uint" },
		},
		stream: async (c, _input, output) => {
			const n = Number(c.args[0])
			for (let x = 1; x <= n; x++) {
				await output([x, x % 5])
				await sleep(20)
			}
			return n * 10
		},
	},
]
