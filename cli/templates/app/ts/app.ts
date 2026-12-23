// The app's node: its data folder, joining a network with an invitation, and the start. No
// input or output here, so a window (Electron, …) can use these functions as they are.
import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { acceptInvite, inviteSas, inviteSasText, isCallError, loadNodeConfig, nodeCall, parseInvite, parseTicket, peerIdProfile, runNode, ticketText, type Invite, type RunningNode, type Ticket, type Value } from "alligator"
import { methods } from "./methods.ts"

const NAME = "my-app"
/** The group a service that invites this app gets here. */
const GROUP = "services"

/** `access.datalog` of a new installation. */
const ACCESS = `// Who may call the methods of this app? At first nobody. To allow it to the service that
// invites the app:
//   1. Remove the two slashes in front of group_prefix below.
//   2. Create the invitation with --mutual: alligator invite create --group users --net --mutual
//      With --confirm as well, somebody at the service first compares the number the app shows.

// group_prefix("${GROUP}", "my-app.");
`

export type App = {
	node: RunningNode
	/** The service that invited this app: its peer ID and addresses. */
	service: Ticket
}

/** The folder for the data of this user: settings, key and rights of this installation. */
export function dataDir(): string {
	const home = homedir()
	if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), NAME)
	if (process.platform === "darwin") return join(home, "Library", "Application Support", NAME)
	return join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), NAME)
}

/** Has this installation accepted an invitation already? */
export const hasJoined = (dir: string): boolean => existsSync(join(dir, "node.json"))

/** The node settings: the network, and the service the app stays connected to. No open port. */
const settings = (i: Invite) => ({
	v: 1,
	seed: "node.seed",
	appKey: i.net,
	profile: peerIdProfile(i.peerId),
	access: "access.datalog",
	invite: { groups: [GROUP] },
	connect: { keep: [ticketText({ peerId: i.peerId, addrs: i.addrs })] },
})

const writeJson = (file: string, value: unknown) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`)

/**
 * Joins the network of an invitation (`ali1…`) and remembers it in `dir`; the key of this
 * installation is created there, too. `show` gets the number to compare with the service.
 */
export async function joinNetwork(dir: string, invitation: string, show: (number: string) => void): Promise<void> {
	const invite = parseInvite(invitation)
	if (invite.net === undefined) throw new Error("the invitation does not name its network: create it with --net")
	await mkdir(dir, { recursive: true })
	const access = join(dir, "access.datalog")
	if (!existsSync(access)) await writeFile(access, ACCESS)
	// a node only for joining: node.json is written once the service has accepted
	const file = join(dir, "join.json")
	await writeJson(file, { ...settings(invite), local: false, connect: false })
	try {
		const node = await runNode(file)
		try {
			show(inviteSasText(inviteSas(invite.code, invite.peerId, node.peerId)))
			await acceptInvite(node, invitation, { backGroups: [GROUP] })
		} finally {
			await node.close()
		}
	} catch (e) {
		throw isCallError(e, 403) ? new Error("the invitation was refused: used, expired or declined") : e
	} finally {
		await rm(file, { force: true })
	}
	await writeJson(join(dir, "node.json"), settings(invite))
}

/** Starts the node with what `joinNetwork` remembered in `dir`. */
export async function startApp(dir: string): Promise<App> {
	const file = join(dir, "node.json")
	const node = await runNode(file, { methods })
	const { connect } = (await loadNodeConfig(file)).config
	const ticket = (connect && connect.keep[0]) || ""
	return { node, service: parseTicket(ticket) }
}

/** Calls a method of the service by its name. */
export function callService(a: App, method: string, ...args: Value[]): Promise<Value> {
	return nodeCall(a.node, a.service.peerId, method, args, { addrs: a.service.addrs })
}
