// The app in the terminal: node main.ts [--data <folder>] [<invitation>]. A window would take
// the place of this file; app.ts and methods.ts stay.
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import { callService, dataDir, hasJoined, joinNetwork, startApp } from "./app.ts"

/** The method the app calls at the service, by its name. */
const METHOD = "my-service.hello"

async function askInvitation(): Promise<string> {
	process.stdout.write("Invitation (ali1…): ")
	for await (const line of createInterface({ input: process.stdin })) return line
	return ""
}

async function start(dir: string, given?: string) {
	const invitation = given ?? (hasJoined(dir) ? undefined : await askInvitation())
	if (invitation !== undefined) {
		await joinNetwork(dir, invitation, (n) => console.log(`Joining, comparison number ${n} …`))
		console.log("Joined. From now on the app starts without the invitation.")
	}
	return startApp(dir)
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { data: { type: "string" } } })
const dir = values.data ?? dataDir()
const app = await start(dir, positionals[0]).catch((e: Error) => {
	console.error(e.message)
	process.exit(1)
})
console.log(`App ${app.node.peer} is running. Stop it with Ctrl+C.`)
console.log(`Its data is in ${dir}`)

const stop = () => void app.node.close().then(() => process.exit(0))
process.once("SIGINT", stop)
process.once("SIGTERM", stop)

try {
	console.log("The service answers:", await callService(app, METHOD, "Anna"))
} catch (e) {
	console.error(`${METHOD}: ${e instanceof Error ? e.message : e}`)
}
