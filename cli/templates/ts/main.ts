// Starts the node: node main.ts <path of node.json>. What it offers is in methods.ts.
import { runNode, tokenEndText } from "alligator"
import { methods } from "./methods.ts"

const node = await runNode(process.argv[2] ?? "node/node.json", {
	methods,
	onHandlerError: (method, e) => console.error(`${method}: ${e instanceof Error ? e.message : e}`),
	onTokenEnds: (t) => console.error(tokenEndText(t)),
}).catch((e: Error) => {
	console.error(e.message)
	process.exit(1)
})
if (node.newKey) console.log("New key created, this node has a new peer ID.")
if (node.seedReadable) console.error("Other users can read the key file and pass for this node: chmod 600")

// Ctrl+C, and SIGTERM from Docker, systemd and Kubernetes
const stop = () => void node.close().then(() => process.exit(0))
process.once("SIGINT", stop)
process.once("SIGTERM", stop)

console.log(`Node ${node.peer} is running. Stop it with Ctrl+C.`)
for (const a of node.addresses) console.log(`Listening on ${a}`)
