// The methods of this app, for others to call. Add your own here. A service in TypeScript can
// offer the same ones with a copy of this file.
import type { ServiceMethod } from "alligator"

// IDs are part of the protocol: 8 and up are yours, never give an old ID a new meaning.
// The node checks every call against `args` before the handler runs.
//
// This runs on the user's computer: ask the user each time before anything delicate. At first
// nobody may call it, see ACCESS in app.ts.
export const methods: ServiceMethod[] = [
	{
		name: "my-app.show",
		id: 8,
		describe: {
			desc: "shows a message to the user",
			args: { t: "tuple", elems: [{ t: "str" }] },
			result: { t: "bool" },
		},
		handler: (c) => {
			console.log(`Message: ${JSON.stringify(c.args[0])}`)
			return true
		},
	},
]
