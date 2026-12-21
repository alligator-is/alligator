/**
 * Languages of `alligator`: German and English, chosen by the system language
 * (`de*` → German, everything else → English). `ALLIGATOR_LANG` or `--lang` override it.
 * Only the output for people is translated; commands, options, file formats and the
 * protocol stay the same in every language.
 */

export type Lang = "de" | "en";

type Params = Record<string, string | number>;

/** Language from `ALLIGATOR_LANG`, then `LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE`, then the system locale. */
export function detectLang(env: Record<string, string | undefined>, systemLocale: string): Lang {
	for (const k of ["ALLIGATOR_LANG", "LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"]) {
		const v = env[k];
		// "C" and "POSIX" mean: no language set
		if (v && v !== "C" && v !== "POSIX" && !v.startsWith("C.")) return langOf(v);
	}
	return langOf(systemLocale);
}

/** `de`, `de-CH`, `de_CH.UTF-8`, `German_Switzerland.1252` → German; everything else English. */
export function langOf(s: string): Lang {
	return /^(de|german)([-_.@]|$)/i.test(s.trim()) ? "de" : "en";
}

/** Fills `{name}` in a text. */
function fill(text: string, p: Params = {}): string {
	return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in p ? String(p[k]) : m));
}

/** Text of a message in a language. */
export function msg(lang: Lang, key: MessageKey, p?: Params): string {
	return fill(MESSAGES[key][lang], p);
}

/** An error whose text is translated only on output (`errorText`). */
export type AdminError = Error & { key: MessageKey; params: Params };

export function fail(key: MessageKey, p: Params = {}): never {
	throw Object.assign(new Error(fill(MESSAGES[key].en, p)), { key, params: p });
}

export function isAdminError(e: unknown): e is AdminError {
	return e instanceof Error && typeof (e as Partial<AdminError>).key === "string" && Object.hasOwn(MESSAGES, (e as AdminError).key);
}

/** Text of an error for the user; errors of the library (English) stay as they are. */
export function errorText(lang: Lang, e: unknown): string {
	if (isAdminError(e)) return msg(lang, e.key, e.params);
	return e instanceof Error ? e.message : String(e);
}

export type MessageKey = keyof typeof MESSAGES;

export const MESSAGES = {
	// cli.ts
	error: { de: "Fehler: {text}", en: "error: {text}" },
	rootFileMissing: { de: "Root-Datei fehlt: {path} (zuerst „root init“)", en: "root file missing: {path} (run “root init” first)" },
	rootPassphrase: { de: "Passphrase des Roots: ", en: "Passphrase of the root: " },
	rootIdMissing: { de: "Root-ID fehlt: --root <root-id> angeben", en: "root ID missing: give --root <root-id>" },
	written: { de: "geschrieben: {path}", en: "written: {path}" },
	noExpiry: { de: "kein Ablauf", en: "no expiry" },
	exists: { de: "{path} gibt es schon; nichts überschrieben", en: "{path} already exists; nothing overwritten" },
	pqOrClassic: { de: "--pq oder --classic, nicht beides", en: "--pq or --classic, not both" },
	newPassphrase: { de: "Neue Passphrase: ", en: "New passphrase: " },
	passphraseShort: { de: "Passphrase zu kurz (mindestens 12 Zeichen)", en: "passphrase too short (at least 12 characters)" },
	rootCreated: { de: "Root angelegt (Profil {profile}): {path}", en: "root created (profile {profile}): {path}" },
	rootShowProfile: { de: "profil  {profile}", en: "profile {profile}" },
	rootShowId: { de: "root-id {id}", en: "root-id {id}" },
	holderMissing: { de: "Peer-ID des Holders fehlt", en: "peer ID of the holder missing" },
	expiryPast: { de: "Ablauf liegt in der Vergangenheit", en: "expiry is in the past" },
	expiryMax: { de: "höchstens {days} Tage (SPEC 8.3)", en: "at most {days} days (SPEC 8.3)" },
	tokenIssued: { de: "Token für {peer}, gültig bis {until}, {bytes} Byte{seal}", en: "token for {peer}, valid until {until}, {bytes} bytes{seal}" },
	plusSeal: { de: " + Siegel", en: " + seal" },
	tokenFileMissing: { de: "Token-Datei fehlt", en: "token file missing" },
	tokenRoot: { de: "root     {id}", en: "root     {id}" },
	tokenSize: { de: "größe    {bytes} Byte, {blocks} Block/Blöcke", en: "size     {bytes} bytes, {blocks} block(s)" },
	tokenExpiry: { de: "ablauf   {date}", en: "expiry   {date}" },
	tokenSealValid: { de: "siegel   gültig", en: "seal     valid" },
	tokenSealInvalid: { de: "siegel   UNGÜLTIG", en: "seal     INVALID" },
	tokenSealMissing: { de: "siegel   fehlt (im Profil pq gewährt das Token so keine Rechte)", en: "seal     missing (in profile pq the token grants no rights this way)" },
	tokenBlock: { de: "\nblock {i} ({kind}, version {version}, revocation-id {id})", en: "\nblock {i} ({kind}, version {version}, revocation-id {id})" },
	blockAuthority: { de: "authority", en: "authority" },
	blockAttenuation: { de: "einschränkung", en: "attenuation" },
	revokeWhatMissing: { de: "Token-Datei oder Revocation-ID fehlt", en: "token file or revocation ID missing" },
	blockMissing: { de: "Block {n} gibt es nicht", en: "block {n} does not exist" },
	neitherFileNorId: { de: "weder Datei noch Revocation-ID: {what}", en: "neither a file nor a revocation ID: {what}" },
	alreadyRevoked: { de: "schon widerrufen", en: "already revoked" },
	revoked: { de: "Widerruf {seq} signiert ({bytes} Byte, gilt bis {until}): {path}", en: "revocation {seq} signed ({bytes} bytes, valid until {until}): {path}" },
	forever: { de: "immer", en: "forever" },
	nodeFilesExist: { de: "gibt es schon, nichts überschrieben: {files}", en: "already exist, nothing overwritten: {files}" },
	nodeCreated: { de: "Knoten angelegt in {dir} (node.seed nie einchecken)", en: "node created in {dir} (never check in node.seed)" },
	accessTemplate: {
		de: `// Lokale Gruppenrechte dieses Knotens (SPEC 8.4, 8.9).
// Das Token bestätigt nur die Gruppe; welche Methoden sie aufrufen darf, steht hier.
// Erlaubt sind nur group_right("gruppe", "methode"); und group_prefix("gruppe", "präfix");

// group_prefix("admins", "admin.");
`,
		en: `// Local group rights of this node (SPEC 8.4, 8.9).
// The token only confirms the group; which methods it may call is written here.
// Only group_right("group", "method"); and group_prefix("group", "prefix"); are allowed.

// group_prefix("admins", "admin.");
`,
	},
	// args.ts
	unknownOption: { de: "unbekannte Option --{name} (Liste mit --help)", en: "unknown option --{name} (list with --help)" },
	needsValue: { de: "--{name} braucht einen Wert", en: "--{name} needs a value" },
	onlyOnce: { de: "--{name} nur einmal angeben", en: "give --{name} only once" },
	expiryUnreadable: { de: "Ablauf nicht lesbar: {s} (z. B. 90d, 12h oder 2027-03-01)", en: "cannot read expiry: {s} (e.g. 90d, 12h or 2027-03-01)" },
	langUnknown: { de: "--lang de oder en", en: "--lang de or en" },
	// main.ts, passphrase.ts
	again: { de: "Noch einmal: ", en: "Once more: " },
	passphraseMismatch: { de: "Passphrasen stimmen nicht überein", en: "passphrases do not match" },
	noTerminal: { de: "keine Passphrase: ALLIGATOR_PASSPHRASE setzen oder in einem Terminal starten", en: "no passphrase: set ALLIGATOR_PASSPHRASE or run in a terminal" },
	// node.ts
	identityMissing: { de: "Identität fehlt: {path} (zuerst „node whoami“)", en: "identity missing: {path} (run “node whoami” first)" },
	identityCreated: { de: "Identität angelegt: {path} (nie einchecken)", en: "identity created: {path} (never check it in)" },
	noSeed: { de: "{path}: kein Seed (64 Hex-Zeichen)", en: "{path}: not a seed (64 hex characters)" },
	localOff: { de: "{node}: lokaler Transport abgeschaltet („local“: false); --local angeben oder über das Netz verbinden", en: "{node}: local transport switched off (“local”: false); give --local or connect over the network" },
	networkArgs: { de: "über das Netz: --peer, --addr (host:port oder Multiaddrs) und --token datei angeben", en: "over the network: give --peer, --addr (host:port or multiaddrs) and --token file" },
	appKeyMissing: { de: "--app-key fehlt", en: "--app-key missing" },
	profileArg: { de: "--profile pq oder classic", en: "--profile pq or classic" },
	noTarget: { de: "kein Ziel: --node node.json oder --peer … angeben, oder zuerst „node connect“", en: "no target: give --node node.json or --peer …, or run “node connect” first" },
	addressUnreadable: { de: "Adresse nicht lesbar: {s} (host:port)", en: "cannot read address: {s} (host:port)" },
	connectFailed: { de: "Verbindung zu {to} gescheitert: {text}", en: "connection to {to} failed: {text}" },
	unreachable: { de: "unerreichbar", en: "unreachable" },
	targetMissing: { de: "Ziel fehlt: --node node.json oder --peer <peer-id> --addr host:port --token datei", en: "target missing: --node node.json or --peer <peer-id> --addr host:port --token file" },
	connected: { de: "verbunden ({kind}), Ziel gemerkt: {path}", en: "connected ({kind}), target saved: {path}" },
	kindLocal: { de: "lokal", en: "local" },
	kindNetwork: { de: "Netz", en: "network" },
	entries: { de: "{n} Einträge", en: "{n} entries" },
	peerLine: { de: "{peer} {direction} {address} seit={since} offen={open}{end}", en: "{peer} {direction} {address} since={since} open={open}{end}" },
	peerEnd: { de: " ende={end}", en: " end={end}" },
	sinceUnreadable: { de: "--since nicht lesbar: {s}", en: "cannot read --since: {s}" },
	rootIdMissingShort: { de: "Root-ID fehlt", en: "root ID missing" },
	rootAdded: { de: "Root hinzugefügt", en: "root added" },
	rootRemoved: { de: "Root entfernt", en: "root removed" },
	usageRoots: { de: "node roots ls | add <root-id> | remove <root-id>", en: "node roots ls | add <root-id> | remove <root-id>" },
	groupNameMissing: { de: "Name der Gruppe fehlt", en: "group name missing" },
	groupSet: { de: "Gruppe {name} gesetzt", en: "group {name} set" },
	groupRemoved: { de: "Gruppe {name} entfernt", en: "group {name} removed" },
	usageGroups: { de: "node groups ls | set <name> [--right m]… [--prefix p.]… | remove <name>", en: "node groups ls | set <name> [--right m]… [--prefix p.]… | remove <name>" },
	tokenRefMissing: { de: "token-ref fehlt", en: "token-ref missing" },
	tokenRemoved: { de: "Token entfernt", en: "token removed" },
	usageTokens: { de: "node tokens ls | put <datei> | remove <token-ref>", en: "node tokens ls | put <file> | remove <token-ref>" },
	usageRevocations: { de: "node revocations put <datei.rev>", en: "node revocations put <file.rev>" },
	revocationAdded: { de: "Widerruf eingetragen", en: "revocation added" },
	keyValueExpected: { de: "schlüssel=wert erwartet: {p}", en: "key=value expected: {p}" },
	configSaved: { de: "gespeichert; wirkt nach dem Neustart des Knotens", en: "saved; takes effect after the node restarts" },
	usageConfig: { de: "node config get | set schlüssel=wert…", en: "node config get | set key=value…" },
	usagePrivacy: { de: "node privacy export | delete <peer-id>", en: "node privacy export | delete <peer-id>" },
	methodCount: { de: "{n} Funktionen und Streams (ob du sie aufrufen darfst, entscheidet der Knoten)", en: "{n} functions and streams (whether you may call them is decided by the node)" },
	methodMissing: { de: "Methode fehlt", en: "method missing" },
	// ticket.ts
	qrInfo: { de: "QR-Code: Version {version} ({size}×{size} Module), Fehlerkorrektur M, Alphanumerik-Modus", en: "QR code: version {version} ({size}×{size} modules), error correction M, alphanumeric mode" },
	qrLarge: { de: "Hinweis: groß für eine Kamera im Terminal; ohne --static-ek und mit weniger Adressen wird er kleiner", en: "note: large for a camera in the terminal; without --static-ek and with fewer addresses it gets smaller" },
	notMultiaddr: { de: "keine gültige Multiaddr: {s}", en: "not a valid multiaddr: {s}" },
	listenUnspecified: { de: "die Listen-Adressen sind unspezifisch (0.0.0.0 bzw. ::): --addr /ip4/<öffentliche-ip>/tcp/<port> angeben", en: "the listen addresses are unspecified (0.0.0.0 or ::): give --addr /ip4/<public-ip>/tcp/<port>" },
	noAddress: { de: "Hinweis: keine Adresse; das Ticket enthält nur die Peer-ID (genügt, wenn der Peer über Discovery auffindbar ist)", en: "note: no address; the ticket contains only the peer ID (enough if the peer can be found via discovery)" },
	staticEkPqOnly: { de: "--static-ek gibt es nur im Profil pq", en: "--static-ek exists only in profile pq" },
	ticketArgMissing: { de: "Ticket oder Datei angeben", en: "give a ticket or a file" },
	ticketInvalid: { de: "Ticket ungültig", en: "invalid ticket" },
	ticketOk: { de: "ticket ok: profil={profile} adressen={addrs} static-ek={ek} zeichen={chars}", en: "ticket ok: profile={profile} addresses={addrs} static-ek={ek} chars={chars}" },
	yes: { de: "ja", en: "yes" },
	no: { de: "nein", en: "no" },
	ticketPeer: { de: "peer-id  {id}", en: "peer-id  {id}" },
	ticketAddr: { de: "adresse  {addr}", en: "address  {addr}" },
	running: { de: "Knoten läuft: {peer}", en: "node running: {peer}" },
	runListen: { de: "  lauscht auf  {addr}", en: "  listening    {addr}" },
	runLocal: { de: "  lokal        {path}", en: "  local        {path}" },
	runDiscovery: { de: "  Suche        {what}", en: "  discovery    {what}" },
	runMethods: { de: "{n} eigene Funktionen und Streams aus Modulen; beenden mit Strg+C", en: "{n} own functions and streams from modules; stop with Ctrl+C" },
	stopped: { de: "Knoten beendet", en: "node stopped" },
	handlerError: { de: "Fehler im Handler {method}: {text}", en: "error in handler {method}: {text}" },
	moduleNoMethods: { de: "{file} exportiert keine Liste „methods“", en: "{file} exports no list “methods”" },
	aborted: { de: "abgebrochen", en: "aborted" },
	qrTooLong: { de: "zu lang für einen QR-Code ({count} Zeichen)", en: "too long for a QR code ({count} characters)" },
	help: {
		de: `alligator – Knoten, Roots, Tokens und Tickets für Alligator v2

  run [node.json] [--module datei.ts]…
        Knoten aus node.json starten, mit Admin-API und den Funktionen und Streams
        der Module (jedes exportiert „methods“); beenden mit Strg+C

  root init [--pq | --classic] [--file root.root]
        Root-Schlüssel erzeugen; die Datei ist mit einer Passphrase verschlüsselt,
        daneben <datei>.id mit der öffentlichen Root-ID
  root show [--file root.root]
        Root-ID und Profil anzeigen (braucht die Passphrase)

  token issue <peer-id> [--right m]… [--prefix p.]… [--group g]… [--expires 90d] [--out datei]
        Token für einen Peer ausstellen (höchstens {days} Tage; im Profil pq mit Siegel)
  token show <datei> [--root <root-id|datei.id>]
        Token prüfen und anzeigen: Blöcke, Ablauf, Siegel, Revocation-IDs
  token attenuate <datei> [--only m | --only p.]… [--expires 1d] [--out datei] [--root …]
        eingeschränkte Kopie erzeugen (braucht keinen Root-Schlüssel)
  token revoke <datei|revocation-id> [--block n] [--until datum] [--out datei] [--file root.root]
        Widerruf signieren; er wird in <root-datei>.revocations gesammelt

  ticket create [node.json] [--addr /ip4/203.0.113.7/tcp/4100]… [--static-ek] [--qr [--light]] [--out datei]
        Ticket (alg1…) eines Knotens zum Teilen; ohne --addr die Listen-Adressen außer 0.0.0.0/::
  ticket show <ticket|datei> [--qr [--light]]
        Ticket prüfen und anzeigen; --qr als QR-Code im Terminal (--light für helle Terminals)

  node init --app-key k [--profile pq|classic] [--listen /ip4/0.0.0.0/tcp/4100]… [--root <root-id|datei.id>]… [--dir .]
        node.seed, node.json und access.datalog für einen Knoten anlegen (überschreibt nichts)
  node check [node.json]
        Konfiguration mit Seed und access.datalog prüfen; alle Fehler auf einmal

  Laufender Knoten (Admin-API, SPEC 11.1). Ziel: --node node.json (lokal, ohne Token)
  oder --peer <peer-id> --addr host:port --token datei… --app-key k [--profile classic]
  (über das Netz mit der eigenen Identität admin.seed); ohne Ziel das aus „node connect“.
  node whoami                    eigene Peer-ID (legt admin.seed an), für „token issue“
  node connect <ziel>            Ziel prüfen und in admin.target.json merken
  node status | peers [--live] | log [--since 1h] [--live]
  node roots ls | add <root-id|datei.id> [--pq-key hex|datei] | remove <root-id>
  node groups ls | set <name> [--right m]… [--prefix p.]… | remove <name>
  node tokens ls | put <datei> | remove <token-ref>
  node revocations put <datei.rev>
  node config get | set schlüssel=wert…   (z. B. mode=open limits.admissionS=5)
  node privacy export | delete <peer-id>   Auskunft bzw. Löschung (SPEC 14.4)
  node methods [--schema]        Funktionen und Streams des Knotens mit Art und Beschreibung
                                 (--schema: dazu args, input, item, result aus $describe)
  node call <methode> [arg…]     Argumente als JSON, hex:… für Bytes, sonst Text

Passphrase: ALLIGATOR_PASSPHRASE oder Eingabe im Terminal.
Sprache: Systemsprache (de* = Deutsch, sonst Englisch); ändern mit --lang de|en oder ALLIGATOR_LANG.`,
		en: `alligator – nodes, roots, tokens and tickets for Alligator v2

  run [node.json] [--module file.ts]…
        start a node from node.json with the admin API and the functions and streams
        of the modules (each exports “methods”); stop with Ctrl+C

  root init [--pq | --classic] [--file root.root]
        create a root key; the file is encrypted with a passphrase,
        next to it <file>.id with the public root ID
  root show [--file root.root]
        show root ID and profile (needs the passphrase)

  token issue <peer-id> [--right m]… [--prefix p.]… [--group g]… [--expires 90d] [--out file]
        issue a token for a peer (at most {days} days; in profile pq with a seal)
  token show <file> [--root <root-id|file.id>]
        check and show a token: blocks, expiry, seal, revocation IDs
  token attenuate <file> [--only m | --only p.]… [--expires 1d] [--out file] [--root …]
        create a restricted copy (needs no root key)
  token revoke <file|revocation-id> [--block n] [--until date] [--out file] [--file root.root]
        sign a revocation; it is collected in <root-file>.revocations

  ticket create [node.json] [--addr /ip4/203.0.113.7/tcp/4100]… [--static-ek] [--qr [--light]] [--out file]
        a node's ticket (alg1…) for sharing; without --addr the listen addresses except 0.0.0.0/::
  ticket show <ticket|file> [--qr [--light]]
        check and show a ticket; --qr as a QR code in the terminal (--light for light terminals)

  node init --app-key k [--profile pq|classic] [--listen /ip4/0.0.0.0/tcp/4100]… [--root <root-id|file.id>]… [--dir .]
        create node.seed, node.json and access.datalog for a node (overwrites nothing)
  node check [node.json]
        check the configuration with seed and access.datalog; all errors at once

  Running node (admin API, SPEC 11.1). Target: --node node.json (local, without token)
  or --peer <peer-id> --addr host:port --token file… --app-key k [--profile classic]
  (over the network with the own identity admin.seed); without a target the one from “node connect”.
  node whoami                    own peer ID (creates admin.seed), for “token issue”
  node connect <target>          check the target and remember it in admin.target.json
  node status | peers [--live] | log [--since 1h] [--live]
  node roots ls | add <root-id|file.id> [--pq-key hex|file] | remove <root-id>
  node groups ls | set <name> [--right m]… [--prefix p.]… | remove <name>
  node tokens ls | put <file> | remove <token-ref>
  node revocations put <file.rev>
  node config get | set key=value…   (e.g. mode=open limits.admissionS=5)
  node privacy export | delete <peer-id>   export or deletion (SPEC 14.4)
  node methods [--schema]        functions and streams of the node with kind and description
                                 (--schema: plus args, input, item, result from $describe)
  node call <method> [arg…]      arguments as JSON, hex:… for bytes, otherwise text

Passphrase: ALLIGATOR_PASSPHRASE or input in the terminal.
Language: system language (de* = German, otherwise English); change with --lang de|en or ALLIGATOR_LANG.`,
	},
} as const satisfies Record<string, { de: string; en: string }>;
