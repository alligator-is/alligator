// Methods of the example node for the browser page (alligator run node.json --module methods.ts).
// `count` is a source: the page reads its items with credits (SPEC 5.3) and can cancel it.
export const methods = [
	{
		name: "echo",
		id: 8,
		describe: { desc: "returns the argument", args: { t: "tuple", elems: [{ t: "str" }] }, result: { t: "str" } },
		handler: (c: { args: unknown[] }) => c.args[0],
	},
	{
		name: "count",
		id: 9,
		kind: 2,
		describe: { desc: "counts to n, one item every 100 ms", args: { t: "tuple", elems: [{ t: "uint" }] }, item: { t: "uint" }, result: { t: "uint" } },
		stream: async (c: { args: unknown[] }, _input: unknown, output: (v: number) => Promise<void>, signal: AbortSignal) => {
			const n = Number(c.args[0]);
			for (let i = 1; i <= n && !signal.aborted; i++) {
				await output(i);
				await new Promise((r) => setTimeout(r, 100));
			}
			return n;
		},
	},
];
