// Methods of the example node for the browser page (README, step 2); main.ts of the service
// starts a node with them. `count` is a source: the page reads its items with credits
// (SPEC 5.3) and can cancel it.
import { KIND, type ServiceMethod } from "alligator"

export const methods: ServiceMethod[] = [
	{
		name: "echo",
		id: 8,
		describe: { desc: "returns the argument", args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "str" } },
		handler: (c) => c.args[0],
	},
	{
		name: "count",
		id: 9,
		kind: KIND.output,
		describe: { desc: "counts to n, one item every 100 ms", args: { t: "tuple", elems: [{ t: "uint" }] }, item: { t: "uint" }, result: { t: "uint" } },
		stream: async (c, _input, output, signal) => {
			const n = Number(c.args[0])
			for (let i = 1; i <= n && !signal.aborted; i++) {
				await output(i)
				await new Promise((r) => setTimeout(r, 100))
			}
			return n
		},
	},
]
