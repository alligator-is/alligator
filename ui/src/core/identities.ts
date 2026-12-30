/**
 * Contracts (identities) of the services of the Alligator app (PLANUNG 9.3b, 61). Shell, Settings,
 * Notifications and Commands follow the shell pattern (PLANUNG 9.3b); Connection, Network,
 * Selection and I18n are Alligator's own. Everything here works without React, so services can be
 * tested headless; only the shell types reference React components.
 */
import type { HwInfo, LoadInfo } from "../services/load.ts"
import type { HeldInfo, InviteInspect } from "../services/invitations.ts"
import type { ComponentType } from "react"
import { createIdentity, type IDisposable } from "./service-container.ts"
import type { Emitter, ReadonlyStore, Store } from "./store.ts"

// ---------------------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------------------

/** App settings (layout, sizes, last targets), persisted in localStorage unless `persist: false`. */
export interface ISettingsService {
	/** Reads a persisted value; `fallback` when missing, unreadable or storage is unavailable. */
	get<T>(key: string, fallback: T): T
	/** Stores a value (JSON-serializable); kept in memory only when storage is unavailable. */
	set<T>(key: string, value: T): void
	/** Deletes a stored value. */
	remove(key: string): void
}
/** Identity of the {@link ISettingsService}. */
export const SettingsServiceIdentity = createIdentity<ISettingsService>("SettingsService")

// ---------------------------------------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------------------------------------

/**
 * The languages of the app, chosen by system language like the command `alligator`. `de-CH` is Swiss
 * Standard German: the German texts in Swiss spelling.
 */
export type Lang = "de" | "de-CH" | "en" | "fr" | "it" | "es"
/** What the user chose: a language, or `system` to follow the system language. */
export type LangChoice = Lang | "system"
/** Texts of the app in its languages. */
export interface II18nService {
	/** The current language; setting it is the same as choosing that language. */
	readonly lang: Store<Lang>
	/** The user's choice, remembered in the settings; `system` (the default) uses {@link system}. */
	readonly choice: Store<LangChoice>
	/** The system language at the start of the app. */
	readonly system: Lang
	/** Text for `key` in the current language, `{name}` replaced from `params`; the key itself when unknown. */
	t(key: string, params?: Record<string, string | number>): string
	/** Adds texts (e.g. of an extension); later additions win. */
	addTexts(texts: Partial<Record<Lang, Record<string, string>>>): IDisposable
}
/** Identity of the {@link II18nService}. */
export const I18nServiceIdentity = createIdentity<II18nService>("I18nService")

// ---------------------------------------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------------------------------------

/** Light (default) or dark, and whether IDs are hidden on the screen; kept in the settings. */
export interface IAppearanceService {
	readonly dark: Store<boolean>
	/** IDs (peers, roots, revocations) shown as dots until the eye shows one; secrets are hidden always. */
	readonly hideIds: Store<boolean>
}
/** Identity of the {@link IAppearanceService}. */
export const AppearanceServiceIdentity = createIdentity<IAppearanceService>("AppearanceService")

// ---------------------------------------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------------------------------------

/** A message shown to the user as a toast. */
export type Notification = {
	/** Severity, decides color and icon. */
	intent: "error" | "warning" | "success" | "info"
	/** The headline. */
	title: string
	/** Optional details below the title. */
	body?: string
}
/** A notification as kept in the history, with its time. */
export type NotificationEntry = Notification & { time: number }
/** Shows notifications; the UI subscribes to `notifications`, headless they are only emitted. */
export interface INotificationService {
	/** Emits every notification passed to `notify`. */
	readonly notifications: Emitter<NotificationEntry>
	/** Shows a notification. */
	notify(notification: Notification): void
	/** Only notes it in the history (the app's log), without a toast and without counting as unread. */
	record(notification: Notification): void
	/** The last notifications, newest first (the toasts go away, the history stays). */
	readonly history: ReadonlyStore<NotificationEntry[]>
	/** Notifications since the history was last read. */
	readonly unread: ReadonlyStore<number>
	markRead(): void
	clearHistory(): void
}
/** Identity of the {@link INotificationService}. */
export const NotificationServiceIdentity = createIdentity<INotificationService>("NotificationService")

// ---------------------------------------------------------------------------------------------------------
// Commands (one command, two ways: the UI and scripts)
// ---------------------------------------------------------------------------------------------------------

/** How a command argument is parsed, see {@link CommandArg}. */
export type CommandArgType = "string" | "number" | "boolean" | "json"
/** An argument of a command. */
export type CommandArg = {
	/** Argument name. */
	name: string
	/** Shown in the command list. */
	description: string
	/** The command fails without it. */
	required?: boolean
	/** How the argument is parsed. Default "string". */
	type?: CommandArgType
}
/** A command, registered with {@link ICommandService.addCommand}. */
export type CommandDescriptor = {
	/** Unique id, e.g. `node.connect`. */
	id: string
	/** Shown in the command list. */
	description: string
	/** Text key: with a title the command is offered in the command palette (Ctrl+K), if it needs no arguments. */
	title?: string
	/** Accepted arguments. */
	args?: CommandArg[]
	/** Returns any JSON-serializable value. */
	execute(args: Record<string, unknown>): unknown | Promise<unknown>
}
/** A command as listed (without its implementation). */
export type CommandInfo = Omit<CommandDescriptor, "execute">

/** Registry and runner of commands. */
export interface ICommandService {
	/** The registered commands. */
	readonly commands: ReadonlyStore<CommandInfo[]>
	/** Registers a command; disposing the result removes it again. */
	addCommand(descriptor: CommandDescriptor): IDisposable
	/** Runs a command; string args are converted according to the declared arg types. */
	execute(id: string, args?: Record<string, unknown>): Promise<unknown>
}
/** Identity of the {@link ICommandService}. */
export const CommandServiceIdentity = createIdentity<ICommandService>("CommandService")

// ---------------------------------------------------------------------------------------------------------
// Connection: the only way to the Rust part of the app (Tauri commands); never to the network directly
// ---------------------------------------------------------------------------------------------------------

/** A node to connect to, as the user gives it (SPEC 11.1). */
export type TargetInput =
	/** Local transport of a node on this computer: path of its `node.json`. */
	| { kind: "local", node: string }
	/** Over the network: ticket `alg1…` or peer ID with address, plus app key and token files. */
	| { kind: "network", ticket?: string, peer?: string, addr?: string, appKey: string, profile?: "classic" | "pq", tokens: string[] }
	/** A connection the Rust part keeps (see {@link IConnectionService.keep}). */
	| { kind: "kept", peer: string, way: "local" | "network" }

/** A connection the Rust part keeps for the next start: its target with ticket and permissions stays there. */
export type KeptConnection = { peer: string, kind: "local" | "network" }

/** An open connection to a node, as the Rust part reports it. */
export type ConnectionInfo = {
	/** Handle of the connection in the Rust part. */
	id: number
	/** Peer ID of the node in text form. */
	peer: string
	/** `local` or `network`. */
	kind: "local" | "network"
	/** Where it is connected to (path, multiaddrs or host:port). */
	to: string
	/** `admin.status` right after connecting (empty if the token does not allow it). */
	status: Record<string, unknown>
	/** The token does not allow `admin.status` (403): connected, but without status. */
	forbidden?: boolean
}

/** Error of a Tauri command: a code for the text catalog and the parameters. */
export type AppError = { code: string, params?: Record<string, string | number> }

/** Calls into the Rust part; `invoke` is Tauri's, or a fake in tests and the browser preview. */
export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>

/**
 * Makes a channel for a Tauri command that sends many messages (Tauri's `Channel`, or a fake in tests):
 * every message (JSON text) goes to `onMessage`, in order.
 */
export type MakeChannel = (onMessage: (text: string) => void) => unknown

/**
 * An event of a stream: an item, the end with the result, or an error (then nothing follows); with input,
 * `sent` (bytes of the file, else items so far); with an output file, `written` (bytes so far) instead of
 * byte items.
 */
export type StreamEvent = { item: unknown } | { end: unknown } | { error: AppError } | { sent: number } | { written: number }

/**
 * Input and output of a stream (SPEC 7.1): kind 1 (input), 2 (output, default) or 3 (both). Input: a file
 * sent in pieces of `chunk` bytes (a single value is at most ~64 KB, SPEC 5), or items. `outFile`: byte
 * items of the output go into that file. Files are read and written in the Rust part.
 */
export type StreamOptions = { kind?: 1 | 2 | 3, inFile?: string, chunk?: number, inItems?: unknown[], outFile?: string }
/** The largest piece of a file and the largest bytes value the app sends (a value is at most ~64 KB). */
export const CHUNK_MAX = 60 * 1024

/**
 * Admin operations the Rust part does with more than JSON arguments: it reads files, root IDs, tokens
 * and peer IDs itself (SPEC 11.1, like `alligator node …`).
 */
export type AdminOp =
	| "roots.ls" | "roots.info" | "roots.add" | "roots.scope" | "roots.remove" | "tokens.put" | "revocations.put"
	| "privacy.export" | "privacy.delete"

/** Connections to nodes through the Rust part. */
export interface IConnectionService {
	/** Whether the app runs inside Tauri (false: browser preview without the Rust part). */
	readonly available: boolean
	/** Info of the app's Rust part: version and own peer ID. */
	/** Version and own peer ID (`peer` in profile pq, `peerClassic` in classic; same seed). */
	appInfo(): Promise<{ version: string, peer: string, peerClassic: string }>
	/** Opens a connection. */
	connect(target: TargetInput): Promise<ConnectionInfo>
	/** Closes a connection. */
	disconnect(id: number): Promise<void>
	/** Keeps a target for the next start (a former one for the same peer and kind is replaced). */
	keep(target: TargetInput, peer: string): Promise<void>
	/** The kept connections. */
	kept(): Promise<KeptConnection[]>
	/** Forgets a kept connection. */
	forget(peer: string, kind: "local" | "network"): Promise<void>
	/** Calls a method with JSON arguments; the result as JSON (bytes as `hex:…`, keys in their order). */
	call(id: number, method: string, args: unknown[]): Promise<unknown>
	/**
	 * Methods of the node (`$manifest`, `$describe`): kind, description and schemas, sorted by name. The
	 * texts in `lang` where the node has them; without `lang` nothing about the language is sent.
	 */
	describe(id: number, lang?: string): Promise<MethodInfo[]>
	/** Candidates of a distributed call over all connected nodes, ranked like the choice (SPEC 12.5). */
	candidates(method: string, kind: number, needs?: string): Promise<CandidateList>
	/** A distributed call over all connected nodes; names the node that answered. */
	balancedCall(method: string, args: unknown[], options?: BalanceInput): Promise<BalancedResult>
	/** Opens a stream (kind 2, or 1 and 3 with `options`); events go to `onEvent`. The result is the stream's handle. */
	openStream(id: number, method: string, args: unknown[], onEvent: (e: StreamEvent) => void, options?: StreamOptions): Promise<number>
	/** Writes bytes (`hex:…`, e.g. a result) to a file; the number of bytes. */
	saveBytes(path: string, hex: string): Promise<number>
	/** A small file as `hex:…` (at most {@link CHUNK_MAX} bytes) for a bytes argument. */
	loadBytes(path: string): Promise<string>
	/** Size and the first 16 bytes (`hex:…`) of a file: to check its format before it is sent. */
	fileHead(path: string): Promise<{ size: number, head: string }>
	/** Ends a stream (the node gets a cancellation); no more events. */
	closeStream(stream: number): Promise<void>
	/**
	 * Copies a secret: not into the history of the clipboard, and cleared after a minute unless
	 * something else was copied. False where the system has no way for it: then nothing was copied.
	 */
	copySecret(text: string): Promise<boolean>
	/** An admin operation with texts (root IDs, peer IDs, file paths); the result as JSON. */
	admin(id: number, op: AdminOp, args: string[]): Promise<unknown>
}
/** Identity of the {@link IConnectionService}. */
export const ConnectionServiceIdentity = createIdentity<IConnectionService>("ConnectionService")

/** A provider in the ranking: `id` is the app's connection handle (`null` if not one of its own). */
export type Candidate = {
	id: number | null, peer: string, tier: number, cost: number, f: number, rtt: number, ownOpen: number,
	load: LoadInfo | null, loadAgeMs: number, hw: HwInfo | null, measuredMs: number | null, state: string,
	/** Groups and zones proven with a token of a root of the app (4e.6); `null` = cannot be checked. */
	groups?: string[] | null,
}
/** A provider left out: `must`, `paused` or `avoid`. */
export type ExcludedCandidate = { id: number | null, peer: string, reason: string }
export type CandidateList = { ranked: Candidate[], excluded: ExcludedCandidate[] }
/** `needs` as JSON text (overrides `$describe` key by key), `mode` `cost`, `roundRobin` or `key`. */
export type BalanceInput = { needs?: string, mode?: "cost" | "roundRobin" | "key", key?: string }
export type BalancedResult = { value: unknown, id: number | null, peer: string }

/** A method of a node from `$describe` (SPEC 7.2). */
export type MethodInfo = {
	name: string
	/** 0 call, 1 sink, 2 source, 3 duplex, 4 notify (SPEC 7.1). */
	kind: number
	desc?: string
	usage?: string
	args?: unknown
	input?: unknown
	item?: unknown
	result?: unknown
	/** "fast": only the newest value counts, single ones may be missing (SPEC 5.7). */
	delivery?: string
	/** An old method: the one of this node to use instead (SPEC 7.3). Only shown, never called by itself. */
	replacedBy?: string
	/** The method is going away, and the node names no other one. */
	deprecated?: boolean
}

// ---------------------------------------------------------------------------------------------------------
// Network: the nodes the app is connected to, as stores
// ---------------------------------------------------------------------------------------------------------

/** A connected node. */
export type NodeEntry = ConnectionInfo & {
	/** Methods from `$manifest` and `$describe`, loaded after connecting. */
	methods: MethodInfo[] | undefined
	/** The language `methods` were asked for in; `undefined`: without one (the node's standard texts). */
	methodsLang?: string
	/** Why the last quiet status check failed (cleared by the next good one). */
	problem?: unknown
}

/** Nodes, their status and methods. */
export interface INetworkService {
	/** The connected nodes. */
	readonly nodes: ReadonlyStore<NodeEntry[]>
	/** Connects and loads the methods; errors are reported (unless `quiet`) and rethrown. */
	connect(target: TargetInput, quiet?: boolean): Promise<NodeEntry>
	/** Closes the connection to a node. */
	disconnect(id: number): Promise<void>
	/** Keeps a target for the next start; errors are only noted. */
	keep(target: TargetInput, peer: string): Promise<void>
	/** The connections kept for the next start. */
	kept(): Promise<KeptConnection[]>
	/** Forgets a kept connection; errors are only noted. */
	forget(peer: string, kind: "local" | "network"): Promise<void>
	/** Loads `admin.status` again; `quiet`: a failure is only noted in `problem` (regular checks). */
	refresh(id: number, quiet?: boolean): Promise<void>
	/**
	 * Someone looks at the methods of a node: loads their texts in the language of the app, unless they
	 * are. Only then the node learns the language (SPEC 7.2). Failures are only noted, the old texts stay.
	 */
	showMethods(id: number): Promise<void>
	/** Calls a method on a node. */
	call(id: number, method: string, args: unknown[]): Promise<unknown>
	/** Candidates of a distributed call over all connected nodes (errors rethrown, not reported). */
	candidates(method: string, kind: number, needs?: string): Promise<CandidateList>
	/** A distributed call over all connected nodes (errors rethrown, not reported). */
	balancedCall(method: string, args: unknown[], options?: BalanceInput): Promise<BalancedResult>
	/** Follows a stream until the result is disposed; errors on opening are reported and rethrown. */
	openStream(id: number, method: string, args: unknown[], onEvent: (e: StreamEvent) => void, options?: StreamOptions): Promise<IDisposable>
	/** An admin operation; errors are reported and rethrown. */
	/** `quiet`: errors only rethrown (a view shows them itself). */
	admin(id: number, op: AdminOp, args: string[], quiet?: boolean): Promise<unknown>
}
/** Identity of the {@link INetworkService}. */
export const NetworkServiceIdentity = createIdentity<INetworkService>("NetworkService")

// ---------------------------------------------------------------------------------------------------------
// Signing: root file, tokens, revocations and tickets, all in the Rust part (SPEC 8, 11.3)
// ---------------------------------------------------------------------------------------------------------

/** An unlocked root (its key stays in the Rust part). */
/** `pqKey`: the public ML-DSA key (hex) in profile pq, needed by nodes to check revocations. */
export type RootInfo = { path: string, rootId: string, profile: "pq" | "classic", pqKey?: string | null, locksInS?: number }

/** A new token. `root` is the path of an unlocked root file; `expiresMs` at most 90 days ahead. */
export type IssueInput = {
	root: string, holder: string, rights: string[], prefixes: string[], groups: string[], expiresMs: number, out?: string,
	/** As a partner of another root: its mandates, as text or files (SPEC 8.13). */
	mandates?: string[],
}
/** An issued token in text form. */
export type IssuedToken = { token: string, bytes: number, seal: boolean, expiresMs: number, out: string | null }
/**
 * A token this app issued, as noted in the app (no token text, no key): for the timeline and the rights
 * overview. `revokedMs` once the app signed a revocation for it.
 */
export type IssuedEntry = {
	issuedMs: number, expiresMs: number, rootId: string, profile: "pq" | "classic", holder: string,
	rights: string[], prefixes: string[], groups: string[], out: string | null, revocationId?: string, revokedMs?: number,
	/** Issued as a partner of another root, with its mandate (SPEC 8.13). */
	partner?: true,
}

/** A block of a token: the authority block first, then restrictions. */
export type TokenBlockInfo = { kind: "authority" | "attenuation", version: number, revocationId: string, code: string }
/** A checked token: `seal` only in profile pq ("none" in classic). */
export type TokenInfo = {
	rootId: string, bytes: number, expiresMs: number | null, seal: "valid" | "invalid" | "missing" | "none", blocks: TokenBlockInfo[],
	/** Mandates that come along with it; null for a broken one. */
	mandates?: (MandateInfo | null)[],
}
/**
 * A mandate (SPEC 8.13): `issuer` lets `partner` (root IDs) issue tokens for these method prefixes and groups, each
 * for at most `maxDays`. `renew`: it holds, but ends within 30 days.
 */
export type MandateInfo = {
	issuer: string, partner: string, prefixes: string[], groups: string[], maxDays: number, fromMs: number, untilMs: number,
	state: "holds" | "renew" | "later" | "over" | "revoked",
}
export type PartnerInput = { root: string, partner: string, prefixes: string[], groups: string[], days: number, maxDays: number }

/** A signed revocation: entry `seq` of the root's log, written to `out`. */
export type Revoked = { seq: number, revocationId: string, bytes: number, untilMs: number | null, out: string }

/** A ticket with its QR code (SVG; null when the ticket is too long for one). */
export type TicketInfo = {
	ticket: string, peer: string, profile: "pq" | "classic", addrs: string[], staticEk: boolean,
	qr: { svg: string, version: number, size: number, large: boolean } | null, warning: string | null,
}

/** Result of a root backup: the folder and the names of the copied files (root file first). */
export type RootBackup = { dir: string, files: string[] }

/** Signing in the Rust part; the UI passes the passphrase once to unlock and never keeps it. */
export interface ISigningService {
	/** The unlocked roots (refreshed regularly: they lock themselves after 15 minutes without use). */
	readonly roots: ReadonlyStore<RootInfo[]>
	/**
	 * Root IDs the app created or unlocked (kept): their tokens confirm the groups and zones of
	 * nodes in the candidates (4e.6, not the roots of the connected node).
	 */
	readonly knownRoots: ReadonlyStore<string[]>
	/** The root file chosen for signing (path). */
	readonly selected: Store<string | undefined>
	createRoot(path: string, profile: "pq" | "classic", passphrase: string): Promise<RootInfo>
	unlock(path: string, passphrase: string): Promise<RootInfo>
	lock(path: string): Promise<void>
	/** Copies a root file with its `.id`, `.revocations`, `.allowed` and `.mandates` into `dir`; no passphrase needed. */
	backup(path: string, dir: string): Promise<RootBackup>
	refresh(): Promise<void>
	issue(input: IssueInput): Promise<IssuedToken>
	/** `quiet`: a failure is only rethrown (trying several roots). */
	inspect(token: string, root: string, quiet?: boolean): Promise<TokenInfo>
	attenuate(token: string, root: string, only: string[], expiresMs?: number, out?: string): Promise<{ token: string, out: string | null }>
	revoke(root: string, what: string, block: number, untilMs?: number, out?: string): Promise<Revoked>
	/** The mandates the root of this file has issued, oldest first; needs no passphrase and reports no failure. */
	partners(root: string): Promise<MandateInfo[]>
	/** Signs a mandate for a partner, after the Rust part has asked the user; `out` is the file for the partner. */
	allowPartner(input: PartnerInput): Promise<MandateInfo & { out: string, text: string }>
	/** Takes everything back from a partner, also mandates that are not in the list; `file` is the revocation for the nodes. */
	revokePartner(root: string, partner: string): Promise<{ file: string, mandates: number }>
	/** Checks a mandate (text or file); a failure is reported. */
	inspectMandate(mandate: string): Promise<MandateInfo>
	/**
	 * Renews the network key with an unlocked root for the node with the `node.json` at `node` on this computer,
	 * which passes it on (SPEC 2.6); `out` and `back` are peer IDs. `from`: when the new key applies (ms).
	 */
	renewKey(root: string, node: string, o: { fast?: boolean, out?: string[], back?: string[] }): Promise<{ from: number }>
	createTicket(node: string, addrs: string[], staticEk: boolean): Promise<TicketInfo>
	inspectTicket(ticket: string): Promise<TicketInfo>
	/** QR code of a text such as an invitation (upper case, alphanumeric mode); null when too long. */
	qr(text: string): Promise<TicketInfo["qr"]>
	/** Tokens issued with this app, newest first (kept in the settings). */
	readonly issued: ReadonlyStore<IssuedEntry[]>
	/** Removes entries from the list (not the tokens themselves). */
	forgetIssued(filter: (entry: IssuedEntry) => boolean): void
}
/** Identity of the {@link ISigningService}. */
export const SigningServiceIdentity = createIdentity<ISigningService>("SigningService")

// ---------------------------------------------------------------------------------------------------------
// Invitations `ali1…` (SPEC 2, PLANUNG 68.6): reading one before it is redeemed, and links that open the app
// ---------------------------------------------------------------------------------------------------------

/** Reads invitations in the Rust part (the code stays there) and receives `alligator://` links (deep link). */
export interface IInviteService {
	/** Who invites, until when, the flags. */
	inspect(text: string): Promise<InviteInspect>
	/** What a token from an invitation allows the node with `node.json` at `node` (`ref`: token-ref as `hex:…`). */
	heldInfo(node: string, ref: string): Promise<HeldInfo>
	/** The last link that opened the app and is not handled yet; the view that takes it sets it back. */
	readonly link: Store<string | undefined>
	/** Brings the app's window to the front (a redemption waits for the person). */
	front(): void
}
/** Identity of the {@link IInviteService}. */
export const InviteServiceIdentity = createIdentity<IInviteService>("InviteService")

// ---------------------------------------------------------------------------------------------------------
// Running nodes from the app (SPEC 11, PLANUNG 61 step 5.4), all in the Rust part
// ---------------------------------------------------------------------------------------------------------

/** A node started by the app. */
export type RunNode = {
	id: number, path: string, engine: "rust" | "node" | "go", program: string | null,
	state: "starting" | "running" | "stopped" | "ended" | "failed",
	peer: string | null, addresses: string[], local: string | null, discovery: string[], methods: number,
	exit: number | null, error: AppError | null, sinceMs: number,
	/** UDP port of the DHT, if it is on; the wanted one when it was not to be had (SPEC 2.3). */
	dhtPort: number | null, dhtPortTaken: number | null,
	/** What went wrong when the node handed its entry to the pkarr relays at the start; it tries again. */
	pkarrError: string | null,
	/** With a DHT on: a name in the app key by which it can be guessed, that of the project, the network or the service (PLANUNG AK8). */
	appKeyName: string | null,
	/** Number of output lines so far (numbered from 0). */
	lines: number,
}
/** What a node is started with; `program` replaces the engine's program, e.g. by one with own methods. */
export type StartInput = { path: string, engine: "rust" | "node" | "go", program?: string }
/** Output lines from `from` on, and the number of the next. */
export type RunOutput = { from: number, lines: string[], next: number }
/** A finding in a `node.json` text; `json` findings carry line and column. */
export type ConfigIssue = { path: string, code: string, message: string, line?: number, column?: number }
/** The peers a node keeps connected, from its `node.json`; `off`: it dials nobody by itself (`"connect": false`). */
export type KeptPeers = { off: boolean, peers: string[] }
/** Starting the app at login (`command`: what the system runs). */
export type AppAutostart = { on: boolean, command: string | null }
/** Own version and where updates come from (`source`: `file`, `built-in` or none). */
export type UpdateInfo = { version: string, target: string, url: string | null, root: string | null, source: "file" | "built-in" | null }
/** A newer version found by `checkUpdate`. */
export type FoundUpdate = { version: string, date: number, notes: string, size: number | null }
/** A new node like `alligator node init`. */
export type InitInput = {
	dir: string, appKey: string, profile: "pq" | "classic", listen: string[], roots: string[], accessTemplate: string,
	/** With an empty `appKey`: a `node.json` of the same network; the Rust part takes the key from there, the UI does not see it. */
	appKeyFrom?: string,
	/** An invitation with `net`: app key and profile come from it in the Rust part (`appKey`, `profile` ignored). */
	invite?: string,
}

/** Starts and stops nodes in the Rust part; reads, checks and writes `node.json`. */
/** Kind of a path chooser. */
export type PickKind = "folder" | "open" | "save"
/** File types of a path chooser: a name and the extensions without dot, e.g. `["JSON", ["json"]]`. */
export type PathFilter = [string, string[]]

/** Apps that open the code of a node. */
export type CodeApp = "vscode" | "claude"
export type CodeInfo = { folder: string | null, apps: CodeApp[] }

export interface IRunService {
	/** The started nodes, newest first (refreshed regularly). */
	readonly nodes: ReadonlyStore<RunNode[]>
	/** The started node whose output is shown. */
	readonly selected: Store<number | undefined>
	/** Path of the `node.json` open in the editor. */
	readonly configPath: Store<string>
	start(input: StartInput): Promise<RunNode>
	stop(id: number): Promise<void>
	output(id: number, from: number): Promise<RunOutput>
	/** Removes stopped, ended and failed nodes from the list. */
	forget(): Promise<void>
	refresh(): Promise<void>
	init(input: InitInput): Promise<string>
	/** `quiet`: errors only rethrown (automatic loading, e.g. a remembered path that is gone). */
	readConfig(path: string, quiet?: boolean): Promise<string>
	/** The app key of a node, also from its `appKeyFile`: for an invitation text, which contains it. */
	appKey(path: string): Promise<string>
	checkConfig(text: string): Promise<ConfigIssue[]>
	writeConfig(path: string, text: string): Promise<void>
	/**
	 * Changes `listen`, `ws` and `proxy` together in a `node.json` (`null`: back to the default); `admin.config.set`
	 * does not take `ws` and `proxy` (SPEC 11.4). With findings nothing is changed. The node uses it after its next start.
	 */
	changeConfig(path: string, changes: Record<string, unknown>): Promise<ConfigIssue[]>
	/** The peers a node keeps connected (`connect.keep`); errors are only rethrown. */
	keptPeers(path: string): Promise<KeptPeers>
	/** Keeps a peer or lets it go; `address`: where this node dialed it (`ip:port`). */
	keepPeer(path: string, peer: string, on: boolean, address?: string): Promise<KeptPeers>
	/** JSON Schema of `node.json` (from the Rust rules). */
	configSchema(): Promise<unknown>
	/**
	 * Chooses a path with the system dialog: a folder, a file to open or a file to save to; undefined
	 * when cancelled or without the Rust part. `start` is where it opens, `filter` the file types.
	 */
	pickPath(kind: PickKind, start?: string, filter?: PathFilter): Promise<string | undefined>
	/** A free folder `Documents/Alligator/<name>` (or `<name>-2` …); undefined without the Rust part. */
	suggestDir(name: string): Promise<string | undefined>
	/** The folder with the code of the node and the apps installed here that can open it (never an error). */
	codeInfo(path: string, program?: string): Promise<CodeInfo>
	/** Opens that folder in `app`. */
	openCode(path: string, app: CodeApp, program?: string): Promise<void>
	/** Copies every file of folder `from` into `to` (missing or empty) and compares the copies. */
	copyFolder(from: string, to: string): Promise<RootBackup>
	/** Nodes that start with the app (by path of `node.json`). */
	readonly autostartNodes: ReadonlyStore<StartInput[]>
	setNodeAutostart(input: StartInput, on: boolean): Promise<void>
	appAutostart(): Promise<AppAutostart>
	setAppAutostart(on: boolean): Promise<void>
	updateInfo(): Promise<UpdateInfo>
	/** Address of the update manifest; `trust`: file from `alligator release trust` (else the root stays). */
	configureUpdates(url: string, trust?: string): Promise<void>
	/** A newer, correctly signed version, or `null`. */
	checkUpdate(): Promise<FoundUpdate | null>
	/** Downloads and checks the update, stops the started nodes, starts the installer; the app ends. */
	installUpdate(): Promise<void>
}
/** Identity of the {@link IRunService}. */
export const RunServiceIdentity = createIdentity<IRunService>("RunService")

// ---------------------------------------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------------------------------------

/** What is selected across views. */
export interface ISelectionService {
	/** The selected node (connection id). */
	readonly node: Store<number | undefined>
	/** Path of the selected `node.json` while that node, started here, is not connected (stopped, starting); `node` is undefined then. */
	readonly waiting: ReadonlyStore<string | undefined>
	/** Selects a node started here, now or once it is connected. */
	showLocal(path: string): void
	/** The selected method of that node. */
	readonly method: Store<string | undefined>
}
/** Identity of the {@link ISelectionService}. */
export const SelectionServiceIdentity = createIdentity<ISelectionService>("SelectionService")

// ---------------------------------------------------------------------------------------------------------
// Shell (layout registry; rendering is done by shell/Shell.tsx, so the service itself also exists headless)
// ---------------------------------------------------------------------------------------------------------

/** The docks around the central area that hold panels. */
export type DockId = "left" | "right" | "top" | "bottom"
/** All docks. */
export const DOCK_IDS: DockId[] = ["left", "right", "top", "bottom"]

/** A panel (tab in a dock), registered with {@link IShellService.addPanel}. */
export type PanelDefinition = {
	/** Unique key, also used in the saved layout. */
	key: string
	/** Tab label (already translated, or a text key resolved by the shell). */
	title: string
	/** Tab icon. */
	icon: ComponentType
	/** The panel's content. */
	content: ComponentType
	/** The dock the panel starts in (until the user moves it). */
	defaultDock: DockId
	/** Position among the panels of the default dock, lower first. Default 0. */
	order?: number
	/** Keep the content mounted while another tab is active. */
	keepMounted?: boolean
	/** Panel-specific actions shown in the panel header toolbar. */
	toolbar?: ComponentType
	/** The layout workspaces this panel is shown in; default: all of them. */
	workspaces?: string[]
}

/**
 * A workspace: the bar at the top switches between them. All services stay the same, only what is shown
 * changes.
 * - "layout": the docks, with an own saved arrangement per workspace (and only its panels)
 * - "tool": the tool takes the area (no docks)
 */
export type WorkspaceDefinition = {
	/** Unique key. */
	key: string
	/** Tab label (text key). */
	title: string
	/** Tab icon. */
	icon?: ComponentType
	/** Position in the workspace bar, lower first. */
	order?: number
	/** Default "layout". */
	kind?: "layout" | "tool"
	/** Layout workspaces: only these panels (in addition to `PanelDefinition.workspaces`); default: all. */
	panels?: string[] | ((panel: PanelDefinition) => boolean)
	/** Called when the workspace is entered; the result is disposed when it is left. */
	activate?: () => IDisposable | void
	/** While false the workspace can't be selected; an active one is left. Default: always. */
	available?: ReadonlyStore<boolean>
	/** Shown in the tab's tooltip (text key). */
	description?: string
}

/** An item of the status bar at the bottom edge of the app. */
export type StatusItemDefinition = ContentDefinition & {
	/** "start": left, "end": right; "bar": at the end of the workspace bar at the top. */
	side: "start" | "end" | "bar"
}

/** A toolbar item of a dock, registered with {@link IShellService.addToolbarItem}. */
export type ToolbarItemDefinition = {
	/** Unique key. */
	key: string
	/** The dock it is shown in. */
	dock: DockId
	/** "top": header toolbar of the dock; "bottom": the end of the dock's tab strip. */
	placement: "top" | "bottom"
	/** Only shown while this panel is active. */
	panelKey?: string
	/** Position among the dock's items, lower first. */
	order?: number
	/** The item itself. */
	component: ComponentType
}

/** Content of the central area, an overlay or a fullscreen layer. */
export type ContentDefinition = {
	/** Unique key. */
	key: string
	/** The content. */
	component: ComponentType
	/** Stacking order, lower first (below). */
	order?: number
	/** Central content: only in these workspaces (default: all). */
	workspaces?: string[]
}

/** The saved state of one dock. */
export type DockState = {
	/** Panel keys in tab order. Keeps keys of panels that are not registered (right now). */
	panels: string[]
	/** Key of the active tab. */
	active?: string
	/** Only the tab strip is shown. */
	collapsed: boolean
	/** Size of the panel area in px (width for left/right, height for top/bottom). */
	size?: number
}
/** The arrangement of the panels in the docks (saved per layout workspace). */
export type LayoutState = {
	/** The state of each dock. */
	docks: Record<DockId, DockState>
}

/** A registered panel; disposing it removes the panel. */
export type PanelHandle = IDisposable & {
	/** The panel's key. */
	readonly key: string
	/** Makes the panel the active tab of its dock. */
	select(): void
	/** Moves the panel into `dock`, at tab position `index` (default: last). */
	moveTo(dock: DockId, index?: number): void
}

/** The layout registry: panels, toolbar items, central content, overlays, workspaces and the dock layout. */
export interface IShellService {
	/** The panels of the current layout workspace. */
	readonly panels: ReadonlyStore<PanelDefinition[]>
	/** The registered toolbar items. */
	readonly toolbarItems: ReadonlyStore<ToolbarItemDefinition[]>
	/** Content of the central area. */
	readonly centralContent: ReadonlyStore<ContentDefinition[]>
	/** Layers above the central area. */
	readonly overlays: ReadonlyStore<ContentDefinition[]>
	/** Layers above the whole app, docks included (e.g. dialogs). */
	readonly fullscreen: ReadonlyStore<ContentDefinition[]>
	/** Items of the status bar (shown when there is one). */
	readonly statusItems: ReadonlyStore<StatusItemDefinition[]>
	/** The dock layout of the current layout workspace. */
	readonly layout: ReadonlyStore<LayoutState>
	/** Headless: only the central content and overlays are rendered; all services keep running. */
	readonly headless: Store<boolean>
	/** Key of the panel tab currently being dragged. */
	readonly dragging: Store<string | undefined>
	/** Registered workspaces by `order`. */
	readonly workspaces: ReadonlyStore<WorkspaceDefinition[]>
	/** Key of the active workspace. */
	readonly activeWorkspace: ReadonlyStore<string>

	/** Registers a panel. */
	addPanel(panel: PanelDefinition): PanelHandle
	/** Registers a toolbar item; disposing the result removes it. */
	addToolbarItem(item: ToolbarItemDefinition): IDisposable
	/** Adds content to the central area; disposing the result removes it. */
	addCentralContent(content: ContentDefinition): IDisposable
	/** Adds a layer above the central area; disposing the result removes it. */
	addOverlay(content: ContentDefinition): IDisposable
	/** Content rendered above the whole app; it should render nothing while it isn't needed. */
	addFullscreen(content: ContentDefinition): IDisposable
	/** Adds an item to the status bar; disposing the result removes it. */
	addStatusItem(item: StatusItemDefinition): IDisposable
	/** Registers a workspace; disposing the result removes it. */
	addWorkspace(workspace: WorkspaceDefinition): IDisposable
	/** Switches to a workspace (ignored while it isn't available). */
	selectWorkspace(key: string): void

	/** The dock a panel is in, if registered. */
	dockOf(key: string): DockId | undefined
	/** Makes a panel the active tab of its dock. */
	selectPanel(key: string): void
	/** Moves a panel into `dock`, at tab position `index` (default: last). */
	movePanel(key: string, dock: DockId, index?: number): void
	/** Tab click: collapse when it is the active tab of an expanded dock, else select and expand. */
	activatePanel(key: string): void
	/** Collapses or expands a dock. */
	setDockCollapsed(dock: DockId, collapsed: boolean): void
	/** Sets the size of a dock's panel area in px. */
	setDockSize(dock: DockId, size: number): void
	/** Restores the default layout of the current workspace. */
	resetLayout(): void
}
/** Identity of the {@link IShellService}. */
export const ShellServiceIdentity = createIdentity<IShellService>("ShellService")

// ---------------------------------------------------------------------------------------------------------
// Nicknames of peers (only in this app, kept in the settings)
// ---------------------------------------------------------------------------------------------------------

/** Own names for peer IDs (nodes, apps, people), so lists show "Laptop" instead of `bqgamaa…`. */
export interface INicknameService {
	/** Peer ID → name. */
	readonly names: ReadonlyStore<Record<string, string>>
	/** Sets a name; an empty name removes it. */
	set(peer: string, name: string): void
}
/** A sample of a node's numbers at one time. */
export type MetricSample = { t: number, connections: number }
/** Numbers of the connected nodes over the last minutes (regular `admin.status`), for live charts. */
export interface IMetricsService {
	/** Connection id → samples, oldest first. */
	readonly samples: ReadonlyStore<Record<number, MetricSample[]>>
	/** Connection id → the last `node.load.get` of nodes that report load (only the current value, no history). */
	readonly loads: ReadonlyStore<Record<number, NodeLoad>>
	/** Checks all nodes now. */
	sample(): Promise<void>
}
/** What a node reports with `node.load.get` (SPEC 12.5). */
export type NodeLoad = { load: LoadInfo, hw: HwInfo | null }
/** Identity of the {@link IMetricsService}. */
export const MetricsServiceIdentity = createIdentity<IMetricsService>("MetricsService")
/** Identity of the {@link INicknameService}. */
export const NicknameServiceIdentity = createIdentity<INicknameService>("NicknameService")

// ---------------------------------------------------------------------------------------------------------
// Licenses of the software of others in the app (PLANUNG LZ2)
// ---------------------------------------------------------------------------------------------------------

/** Reads the licenses the installer brings along. */
export interface ILicenseService {
	/** The whole text; `undefined` when this build has none (only an installed app does). */
	thirdParty(): Promise<string | undefined>
}
/** Identity of the {@link ILicenseService}. */
export const LicenseServiceIdentity = createIdentity<ILicenseService>("LicenseService")
