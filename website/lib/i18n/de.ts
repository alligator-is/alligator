import type { Dict } from "./en"

export const de: Dict = {
	nav: { start: "Erste Schritte", spec: "Spezifikation", api: "API", examples: "Anleitungen", app: "App", downloads: "Downloads", main: "Hauptmenü", language: "Sprache", repo: "Quellcode auf GitHub" },
	skip: "Zum Inhalt springen",
	preview: "Vorschau: Diese Website ist noch nicht veröffentlicht.",
	code: { copy: "Kopieren", copied: "Kopiert" },
	home: {
		title: "Alligator – verschlüsseltes Peer-to-Peer-RPC",
		description:
			"Alligator v2: verschlüsseltes Peer-to-Peer-RPC. Knoten bieten Methoden an, Biscuit-Tokens entscheiden, wer was aufrufen darf; Noise und ML-KEM; nativ in Rust, Go und TypeScript.",
		kicker: "Alligator v2 · Entwurf {version}",
		h1: "Verschlüsseltes Peer-to-Peer-RPC",
		lead: "Knoten bieten Methoden an, und Biscuit-Tokens entscheiden, wer was aufrufen darf. Verbindungen sind mit Noise verschlüsselt und standardmäßig zusätzlich mit dem Post-Quanten-Verfahren ML-KEM. Nativ in Rust, Go und TypeScript, ohne FFI, mit dem Befehl {cmd} und einer Desktop-App.",
		start: "Loslegen",
		readSpec: "Spezifikation lesen",
		pagesLabel: "Seiten",
		pages: {
			spec: "Das ganze Protokoll, mit Inhaltsverzeichnis und Suche.",
			api: "Jede Funktion und jeder Typ von Rust, Go und TypeScript, aus dem Code.",
			start: "Installieren, ein erstes Projekt in Rust, Go und TS, Streams.",
			app: "Schritt-für-Schritt-Anleitungen für die Desktop-App.",
			examples: "Erster Knoten, Methoden in Rust, Go und TS, Streams, Einladungen.",
			downloads: "Die App für Windows und Linux, der Befehl und die Bibliotheken für Rust, Go und npm.",
		},
		whatTitle: "Was es kann",
		features: [
			["Aufrufe", "Ein Grundbaustein für Aufruf, Benachrichtigung, Source-, Sink- und Duplex-Streams, mit Credits, Abbruch und Zeitlimits. Argumente werden gegen die Schemas aus $describe geprüft."],
			["Rechte", "Biscuit-Tokens mit Datalog entscheiden, wer was aufrufen darf: je Methode oder Präfix, über Gruppen, befristet, widerrufbar."],
			["Verschlüsselung", "Noise IK von Ende zu Ende. Das Standardprofil pq ergänzt ML-KEM-768 gegen Quantencomputer und ML-DSA-65-Siegel auf Tokens. Wenig Verkehr: ein klassischer Handshake braucht 222 Bytes."],
			["Einander finden", "Signierte Adresseinträge und Tickets, mDNS im LAN, Relays, Hole Punching, Port-Mapping, IPv6, QUIC neben TCP und WebSocket auch aus dem Browser."],
			["Einladungen", "Ein Link oder QR-Code mit Einmalcode; Dateien kopierst du keine. Eigene Geräte werden verknüpft."],
			["Lastverteilung", "Aufrufe gehen an den Anbieter mit der geringsten Last, der zu den Anforderungen des Aufrufs passt, wahlweise innerhalb von Gruppen und Zonen."],
			["Datenschutz", "Ein pseudonymes Audit-Protokoll mit kurzer Aufbewahrung, Export und Löschung je Peer (DSGVO, Schweizer DSG)."],
		],
		command:
			"Der Befehl {cmd} startet Knoten mit der Engine {rust}, {go} oder {node}, verwaltet sie und stellt Roots, Tokens und Tickets aus. Die Desktop-App kann dasselbe mit einer Oberfläche; ihre Schlüssel bleiben in ihrem Rust-Teil.",
		getTitle: "Installieren",
		getText: "Das Protokoll ist noch ein Entwurf (Spezifikation {version}), und die Pakete sind eine Alpha: Format und API dürfen sich noch ändern.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 26 oder neuer; läuft auch im Browser über WebSocket." },
		go: { label: "Go", note: "Paketname alligator." },
		rust: { label: "Rust (crates.io)", note: "Im Code: use alligator::*;" },
		cli: { label: "Befehl alligator", note: "Startet und verwaltet Knoten, stellt Roots, Tokens und Tickets aus." },
	},
	downloads: {
		title: "Downloads",
		description: "Die Desktop-App für Windows und Linux, der Befehl alligator und die Bibliotheken für Rust, Go und npm.",
		programsTitle: "Programme zum Herunterladen",
		programsText: "Die Desktop-App, Version {version}, ist eine Alpha: noch in Entwicklung, Fehler sind möglich. Der Befehl {cmd} steckt in jedem Installer, und es gibt ihn auch als einzelne Datei.",
		system: "System",
		file: "Datei",
		files: {
			windows: "Windows 10 oder 11",
			deb: "Debian 12, Ubuntu 22.04 oder neuer",
			rpm: "Fedora",
			cmdWindows: "Nur der Befehl, Windows",
			cmdLinux: "Nur der Befehl, Linux",
			cmdLinuxX64: "Nur der Befehl, jedes Linux (x86_64)",
			cmdLinuxArm64: "Nur der Befehl, jedes Linux (ARM64)",
		},
		more: "Prüfsummen, Lizenzen und wie man jede Datei installiert: {release}.",
		release: "Release auf GitHub",
		notesTitle: "Gut zu wissen",
		notes: [
			"Windows warnt vor dem Start, weil der Installer keine bezahlte Signatur hat. Vergleiche zuerst die Prüfsumme; danach startet er mit „Weitere Informationen“ und „Trotzdem ausführen“.",
			"Benenne die einzelne Datei in `alligator` um (Windows: `alligator.exe`) und lege sie in einen Ordner aus deinem `PATH`. Unter Linux machst du sie vorher mit `chmod +x` ausführbar.",
			"Die App sucht noch nicht selbst nach neuen Versionen.",
			"Für macOS gibt es die App noch nicht. Den Befehl kannst du dort mit Rust bauen, siehe unten.",
		],
		libsTitle: "Bibliotheken und Befehl",
		libsText: "So holst du sie:",
	},
	spec: {
		title: "Spezifikation",
		description: "Die Spezifikation des Protokolls Alligator v2: Identität, Handshake, Aufrufe, Rechte, Verwaltung, NAT-Traversal, Datenschutz.",
		kicker: "Spezifikation · Entwurf {version}",
		license:
			"„{title}“, Alligator-Mitwirkende, lizenziert unter {cc}. Hier unverändert gezeigt, von Markdown in HTML umgewandelt. Codebeispiele darin dürfen auch unter MIT OR Apache-2.0 verwendet werden; der Name „Alligator“ ist nicht lizenziert.",
		/** German shows the original, never a translation. */
		licenseTranslated:
			"",
		side: "Suche und Inhalt",
		search: "Spezifikation durchsuchen",
		searchHint: "z. B. {word}",
		none: "Nichts gefunden.",
		one: "1 Abschnitt gefunden.",
		many: "{n} Abschnitte gefunden.",
		more: "{n} Abschnitte gefunden, die ersten {shown} angezeigt.",
		contents: "Inhalt",
		contentsLabel: "Inhalt der Spezifikation",
		anchor: "Link zu {title}",
		/** Only the other languages say that the text is German. */
		onlyGerman: "",
		onlyGermanText: "",
		/** German shows the original: no note about translations. */
		original: "",
		translated: "",
		translatedText: "",
		fallback: "",
		fallbackText: "",
		behind: "",
	},
	api: {
		title: "API-Referenz",
		description: "Referenz der Alligator-Bibliotheken für Rust, Go und TypeScript, aus ihrem Code erzeugt.",
		lead: "Jede öffentliche Funktion, jeder Typ und jede Konstante der drei Bibliotheken, bei jedem Bau dieser Website aus dem Code und seinen Kommentaren gelesen.",
		translated: "Übersetzung",
		translatedText: "Die Beschreibungen sind aus den englischen Kommentaren im Code übersetzt. Wo beide voneinander abweichen, gilt die {original}. Namen, Signaturen und Code bleiben, wie sie sind.",
		original: "englische Fassung",
		untranslated: "Englischer Originaltext, noch nicht übersetzt",
		alsoIn: "Auch in",
		library: "{name}-API",
		count: "{n} Einträge in {m} {unit}",
		modules: "Modulen",
		files: "Dateien",
		moduleList: "Module",
		fileList: "Dateien",
		install: "Installieren",
		use: "Im Code",
		search: "{name}-API durchsuchen",
		searchHint: "z. B. call",
		none: "Nichts gefunden.",
		one: "1 Eintrag gefunden.",
		many: "{n} Einträge gefunden.",
		more: "{n} Einträge gefunden, die ersten {shown} angezeigt.",
		source: "Quelle",
		sourceOf: "Quelle von {name} auf GitHub",
		contents: "Inhalt",
	},
	app: {
		title: "Desktop-App",
		get: "Die App gibt es als Alpha für Windows und Linux: {downloads}.",
	},
	start: {
		title: "Erste Schritte",
		description: "Erste Schritte mit Alligator: installieren, ein Projekt und einen Service in Rust, Go oder TypeScript anlegen, starten, aufrufen, eine eigene Methode dazuschreiben und testen.",
		lead: "In wenigen Minuten zu deinem ersten Service: anlegen, starten, aufrufen und eine eigene Methode dazuschreiben. Die Sprache wählst du: Rust, Go oder TypeScript.",
		words: [
			"Ein **Service** ist ein Programm, das Methoden anbietet, die andere aufrufen können.",
			"Ein **Netz** sind alle Services und Geräte, die miteinander reden können. Zum Entwickeln gibt es das Netz `dev`, das nur auf deinem Rechner läuft.",
			"Der **Root** ist der Hauptschlüssel eines Netzes. Er entscheidet, wer was aufrufen darf.",
		],
		installTitle: "1. Alligator installieren",
		installText: "Du brauchst den Befehl {cmd}. Du installierst ihn mit Rust; er wird dabei übersetzt, das dauert ein paar Minuten:",
		installBinstall: "Schneller geht es mit {tool}: Es holt den fertigen Befehl für Windows und Linux und übersetzt nur auf anderen Systemen:",
		installReady: "Für Windows und Linux gibt es den Befehl auch fertig, ohne Rust: {downloads}.",
		alpha: "Alligator ist noch in Entwicklung, Fehler sind möglich. Das hier ist eine Alpha: Format und API dürfen sich noch ändern. Nimm deshalb für alle Knoten dieselbe Version.",
		tools: "Dazu kommt das Werkzeug deiner Sprache: Rust ab 1.101, Go ab 1.27 oder Node.js ab 26. Fehlt es, sagt dir der Befehl, wo du es bekommst.",
		projectTitle: "2. Ein Projekt anlegen",
		projectText: "Ein Projekt ist ein Ordner für alle deine Services. Der Befehl legt ihn an und fragt nach einer Passphrase:",
		projectRoot: "Die Passphrase schützt den Root deines Netzes `dev`. Er liegt nicht im Projekt, sondern im Ordner `.alligator` in deinem Benutzerordner; so gerät er nie in Git.",
		serviceTitle: "3. Einen Service anlegen",
		serviceText: "Unser Service heißt `greeter`. Wähle deine Sprache:",
		language: "Programmiersprache",
		codeText: "Der Service kann schon zwei Dinge: `greeter.hello` gibt eine Antwort, `greeter.count` schickt mehrere Zahlen nacheinander (ein Stream). Beides steht in einer Datei:",
		treeText: "Dein Code und die Einstellungen liegen getrennt. So läuft derselbe Code später auch in einem anderen Netz, zum Beispiel auf deinem Server:",
		files: "Ordner",
		runTitle: "4. Starten",
		runText: "Dieser Befehl baut und startet alle Services des Projekts. Er läuft weiter, bis du Strg+C drückst:",
		output: "Ausgabe",
		runKey: "Beim ersten Start legt der Service seinen eigenen Schlüssel an (`node.seed`). Daraus entsteht seine Peer-ID, also sein Name im Netz. Der Schlüssel ist geheim; die `.gitignore` des Projekts hält ihn aus Git heraus. Der erste Bau mit Rust dauert ein paar Minuten, danach geht es schnell.",
		callTitle: "5. Aufrufen",
		callText: "Öffne ein zweites Terminal im Ordner `my-stack`. `--node` sagt, welchen Service du meinst:",
		connectText: "`--node` musst du nicht jedes Mal tippen: `node connect` merkt sich den Service für diesen Ordner, in der Datei `admin.target.json`. Es ist immer nur einer; für einen anderen gibst du weiter `--node` an oder verbindest dich neu.",
		wrongText: "Passt ein Argument nicht, lehnt der Service den Aufruf ab, bevor dein Code läuft. Hier ist `x` keine Zahl:",
		appTitle: "Oder mit der Desktop-App",
		appNote: "Die App gibt es für Windows und Linux: {downloads}. Damit geht es so:",
		appSteps: [
			"Im Arbeitsbereich „Knoten“ auf „Gerät verbinden“ klicken.",
			"Bei „Oder ein Knoten auf diesem Computer (node.json)“ die Datei `networks/dev/greeter/node.json` wählen und „Verbinden“ klicken.",
			"Den Knoten in der Liste wählen, unter „Methoden“ auf `greeter.hello` klicken, einen Namen eintragen und „Ausprobieren“ klicken.",
		],
		addTitle: "6. Eine eigene Methode dazuschreiben",
		addText: "Füge diesen Eintrag am Ende der Liste ein, nach `greeter.count`:",
		addSaved: "Speichern genügt: `alligator dev` baut den Service neu und startet ihn. Baut er nicht, siehst du den Fehler, und die vorige Fassung läuft weiter.",
		idText: "Jede Methode hat einen Namen und eine Nummer (`id`). Über die Leitung geht nur die kurze Nummer, das spart Daten. Beide dürfen in einem Service nur einmal vorkommen, deine Nummern beginnen bei 8; 0 bis 7 gehören Alligator selbst, etwa für das Vorlegen von Rechten und Einladungen. Gib eine alte Nummer nie einer anderen Methode. In einem anderen Service darfst du dieselben Nummern wieder verwenden.",
		testTitle: "7. Testen",
		testText: "Der Service bringt Tests mit. Sie starten ihn mit Testschlüsseln im selben Prozess und rufen seine Methoden auf, ohne Netz:",
		nextTitle: "Wie geht es weiter?",
		next: {
			"several-services": "einen Service einen anderen aufrufen lassen.",
			docker: "den Service als Container bauen und auf einem Server betreiben.",
			kubernetes: "mehrere Instanzen hinter einer Adresse.",
			invitations: "jemand anderem erlauben, deinen Service aufzurufen.",
			"load-balancing": "Aufrufe auf mehrere Knoten verteilen.",
		},
		streams: "Ein Beispiel mit allen fünf Arten von Methoden, auch mit Streams in beide Richtungen: {rust}, {go}, {ts}.",
		apiRef: "API-Referenz",
	},
	examples: {
		title: "Anleitungen",
		description: "Anleitungen Schritt für Schritt: erster Knoten, Methoden in Rust, Go und TypeScript, Streams, Einladungen, mehrere Services, Docker, Kubernetes, Datenschutz, Lastverteilung, QUIC, Browser.",
		lead: "Anleitungen Schritt für Schritt: was du installierst, welche Dateien du schreibst, wie du es startest und wie du prüfst, dass es läuft. Jeder Schritt wurde mit dem aktuellen Code ausgeführt; Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.",
		all: "Alle Anleitungen",
		need: "Was du brauchst",
		needs: {
			cli: "Den Befehl `alligator`. Du installierst ihn mit Rust, das dauert ein paar Minuten:",
			ts: "Node.js 26 oder neuer.",
			go: "Go 1.27 oder neuer.",
			rust: "Rust 1.101 oder neuer.",
		},
		groups: {
			start: { title: "Einstieg", text: "Ohne eine Zeile Code, nur mit dem Befehl `alligator`: Hier lernst du Knoten, Root und Token kennen. Fang hier an." },
			languages: { title: "Eigene Methoden", text: "Dieselben zwei Methoden in drei Sprachen. Nimm die, die du kennst; eine reicht." },
			more: { title: "Mehr können", text: "Streams, Einladungen, mehrere Services, Lastverteilung, SSH über einen Knoten, QUIC und der Browser. Jede Anleitung sagt oben, worauf sie aufbaut." },
			run: { title: "Betreiben", text: "Einen Service auf einen Server bringen: zuerst mit Docker, dann mehrfach mit Kubernetes. Und wissen, welche Daten über andere er aufbewahrt und wie viel er schafft." },
		},
		stepCount: "{n} Schritte",
		goal: "Am Ende hast du",
		sketchTitle: "Wer mit wem spricht",
		sketchText: "Was in dieser Anleitung passiert, von oben nach unten. Wörter in Großbuchstaben sind Nachrichten des Protokolls: CALL ruft eine Methode auf, NOTIFY ebenso, aber ohne Antwort, ITEM ist ein Teil eines Streams, DONE das Ergebnis, ERROR ein Fehler mit seinem Code. Alles andere ist keine Nachricht des Protokolls: Dateien, Texte und Befehle, die du weitergibst oder eintippst, eine Seite vom Webserver oder die Verbindung selbst.",
		tipsTitle: "Gut zu wissen",
		tips: [
			"Jeder Block sagt, in welchem Terminal er läuft: Terminal 1 führt meist den Knoten aus, Terminal 2 spricht mit ihm. Blöcke „Ausgabe“ zeigen, was erscheinen sollte; die tippst du nicht ab.",
			"Wo `<peer-id>` oder `…` steht, setzt du deine Werte ein: Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.",
			"Unter Windows nimmst du PowerShell. In Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade.",
			"`root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`.",
			"Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch. Die Ausgaben hier sind englisch; mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).",
		],
		termsLabel: "Begriffe: {terms}",
		terms: {
			node: { name: "Knoten", text: "Ein Programm, das Methoden anbietet und Aufrufe annimmt: auf deinem Rechner, einem Server oder einem anderen Gerät. Jeder Knoten hat einen eigenen geheimen Schlüssel (`node.seed`)." },
			method: { name: "Methode", text: "Eine Funktion, die ein Knoten über das Netz anbietet, mit einem Namen wie `admin.status` oder `greeter.hello`. Wer sie aufrufen darf, entscheiden Tokens." },
			root: { name: "Root", text: "Dein Hauptschlüssel, verschlüsselt mit einer Passphrase. Er unterschreibt Tokens, und Knoten, die ihm vertrauen, nehmen sie an. Er bleibt bei dir und muss nie auf einen Server." },
			token: { name: "Token", text: "Eine vom Root unterschriebene Erlaubnis: welche Peer-ID welche Methoden aufrufen darf und wie lange. Liegt als Datei bei dem, der aufruft, oder als Text `alt1…`." },
			appKey: { name: "App-Key", text: "Trennt dein Netz von anderen: Nur Knoten mit demselben App-Key sprechen miteinander, ein Token allein reicht nicht. Er ist zufällig und steht in `app.key`." },
			peerId: { name: "Peer-ID", text: "Die Kennung eines Knotens oder Geräts, berechnet aus seinem geheimen Schlüssel. Rechte gehören immer zu einer Peer-ID; ein neuer Schlüssel ist eine neue Peer-ID." },
			ticket: { name: "Ticket", text: "Ein Text `alg1…` oder QR-Code mit Peer-ID und Adressen eines Knotens: wer er ist und wo er erreichbar ist. Rechte enthält es keine." },
			multiaddr: { name: "Multiaddr", text: "Eine Adresse als Pfad: `/ip4/127.0.0.1/tcp/4100` ist die IP-Adresse 127.0.0.1 mit dem TCP-Port 4100. Ein `/ws` am Ende heißt WebSocket, und `/udp/4100/quic-v1` heißt QUIC auf dem UDP-Port 4100." },
			group: { name: "Gruppe", text: "Ein Name für mehrere Rechte, zum Beispiel `users`. Ein Token nennt nur die Gruppe; was sie erlaubt, steht beim Knoten in `access.datalog`." },
			invitation: { name: "Einladung", text: "Ein Text `ali1…`, QR-Code oder Link mit einem Einmal-Code. Wer sie einlöst, bekommt ein Token für die Gruppen der Einladung, ohne dass du Dateien kopierst." },
			relay: { name: "Relay", text: "Ein Knoten mit öffentlicher Adresse, über den zwei Geräte verbinden, die einander nicht direkt erreichen, etwa hinter Routern. Lesen kann das Relay nichts: Die Verbindung bleibt Ende-zu-Ende verschlüsselt." },
			service: { name: "Service", text: "Dein Programm, angelegt mit `alligator new service`: Es startet einen Knoten mit deinen Methoden. Seine Einstellungen liegen in einem eigenen Ordner." },
			network: { name: "Netz", text: "Die Knoten, die demselben Root vertrauen und denselben App-Key haben. `alligator new` legt das Netz `dev` für deinen Rechner an; für Server legst du ein eigenes an, etwa `prod`." },
			stream: { name: "Stream", text: "Ein Aufruf, bei dem zwischen Anfrage und Ergebnis Items fließen: vom Knoten zu dir (Source), von dir zum Knoten (Sink) oder in beide Richtungen (Duplex)." },
			schema: { name: "Schema", text: "Die Beschreibung der Argumente und des Ergebnisses einer Methode. Der Knoten prüft jeden Aufruf daran und lehnt falsche mit 400 ab, bevor dein Code läuft." },
			errorCode: { name: "Fehlercode", text: "Eine Zahl wie bei HTTP: 400 falsche Argumente, 403 nicht erlaubt, 404 unbekannte Methode, 499 abgebrochen, 504 keine Antwort in der Zeit. Ab 1000 sind es deine eigenen." },
		},
		prev: "Vorherige Anleitung",
		next: "Nächste Anleitung",
		pagerLabel: "Weitere Anleitungen",
		charts: "Messwerte",
		system: "Betriebssystem",
		steps: "Schritt für Schritt",
		test: "Ausprobieren",
		stop: "Beenden und aufräumen",
		stopText: "Drücke Strg+C in jedem Terminal, in dem ein Knoten läuft. Die Ordner enthalten Geheimnisse: `node.seed`, `app.key`, `*.root`, `admin.seed` und die Token-Dateien, dazu neben jeder node.json die Ordner, die der Knoten anlegt (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Checke sie nie ein; eine `.gitignore` für das Projekt:",
		output: "Ausgabe",
		terminal: "Terminal {n}",
		readOn: "Weiterlesen",
		inRepo: "Im Repository:",
		items: {
			"first-node": {
				title: "Dein erster Knoten",
				summary: "Einen Root und einen Knoten anlegen, ihn starten und ein zweites Gerät darauf zugreifen lassen.",
				goal: "Einen laufenden Knoten, der nur Peers mit einem Token von deinem Root hereinlässt, und ein zweites Gerät, das genau eine Methode aufrufen darf.",
				sides: ["Root", "Knoten", "Zweites Gerät"],
				notes: [
					"steht in node.json: Der Knoten vertraut ihm",
					"darf 7 Tage lang admin.status aufrufen",
					"mit Token und App-Key",
					"erlaubt",
					"",
					"nicht im Token: abgelehnt",
				],
				intro: "Ein Knoten bietet seinen Peers Methoden an. Der Root ist dein Hauptschlüssel: Knoten vertrauen ihm, und die Tokens, die er signiert, entscheiden, wer was aufrufen darf. Hier legst du beides mit dem Befehl alligator an, startest den Knoten, schaust ihn an und lässt ein zweites Gerät herein.",
				needs: ["Den Befehl `alligator`, sonst nichts: Dieser Knoten hat nur seine eingebauten Methoden."],
				steps: [
					{
						title: "Einen Root anlegen",
						text: "`root init` fragt nach einer Passphrase und legt den Root-Schlüssel verschlüsselt in `my-net.root` ab; daneben steht in `my-net.root.id` die öffentliche Root-ID (`bq…`). Behalte die Passphrase: Du brauchst sie, um Tokens auszustellen.",
					},
					{
						title: "Den Knoten einrichten",
						text: "`node init` schreibt `node.seed` (den geheimen Schlüssel des Knotens), `node.json` (seine Einstellungen), `access.datalog` (Rechte von Gruppen) und `app.key`. Darin steht ein zufälliger App-Key. Er trennt dein Netz von anderen: Nur Knoten mit demselben App-Key können miteinander sprechen. Halte ihn geheim, und gib ihn weiteren Knoten deines Netzes mit `--app-key-file` mit.",
					},
					{
						title: "node.json ansehen und prüfen",
						text: "`mode: closed` lässt nur Peers mit einem gültigen Token von einem der `roots` herein. `listen` sagt, wo der Knoten lauscht; 127.0.0.1 heißt: nur für diesen Rechner. `node check` meldet alle Fehler auf einmal.",
					},
					{
						title: "Den Knoten starten",
						text: "Der Knoten läuft, bis du ihn beendest. Neben seiner Netzadresse lauscht er an einer lokalen Pipe (unter Linux und macOS eine Socket-Datei): Befehle auf demselben Rechner erreichen ihn dort ohne Token.",
					},
					{
						title: "Den laufenden Knoten ansehen",
						text: "Öffne ein zweites Terminal im Ordner über `first-node`. Ein Knoten ohne eigene Methoden bietet nur seine eingebauten Methoden `admin.` und `node.` an; die Anleitungen zu Methoden fügen deine eigenen hinzu.",
					},
					{
						title: "Ein zweites Gerät: seine Peer-ID",
						text: "Das zweite Gerät ist ein drittes Terminal im selben übergeordneten Ordner; auf einem echten zweiten Rechner geht es genauso. `node whoami` legt seine Identität an (`admin.seed`) und zeigt seine Peer-ID.",
					},
					{
						title: "Ein Token für das zweite Gerät",
						text: "Zurück in Terminal 2: Der Root signiert ein Token, mit dem genau dieser Peer sieben Tage lang `admin.status` aufrufen darf. Ohne `--file` sucht der Befehl `root.root`.",
					},
					{
						title: "Das Ticket des Knotens",
						text: "Ein Ticket (`alg1…`) enthält Peer-ID und Adressen des Knotens, damit man es als Text oder QR-Code (`--qr`) weitergeben kann. Das zweite Gerät liest es mit `ticket show`.",
					},
				],
				test: [
					{
						title: "Den Knoten vom zweiten Gerät aus aufrufen",
						text: "Über das Netz, mit Peer-ID und Adresse aus dem Ticket, dem Token und dem App-Key. Auf einem echten zweiten Computer kopierst du dafür `app.key` dorthin.",
					},
					{
						title: "Eine Methode ohne Recht wird abgelehnt",
						text: "Das Token erlaubt nur `admin.status`, also antwortet der Knoten mit `403`. Sein Audit-Log hält die Ablehnung fest.",
					},
				],
			},
			"methods-typescript": {
				title: "Methoden in TypeScript",
				summary: "Methoden und einen Stream in TypeScript schreiben, von einem Knoten anbieten lassen, aufrufen und testen.",
				goal: "Einen Service in TypeScript mit einer Methode und einem Stream, den du von der Kommandozeile aufrufst und mit einem automatischen Test prüfst.",
				sides: ["Befehl alligator", "Dein Service"],
				notes: ["", "ein Aufruf, eine Antwort", "", "eine Source: Items …", "… dann das Ergebnis", "", "passt nicht zum Schema: Dein Code läuft gar nicht erst"],
				intro: "Methoden sind einfache Funktionen mit einem Namen, einer Nummer und einer Beschreibung ihrer Argumente. `alligator new service` schreibt ein Programm, das einen Knoten mit deinen Methoden startet; Node.js führt die TypeScript-Dateien direkt aus, ein Build-Schritt ist nicht nötig.",
				needs: ["Den Befehl `alligator`.", "Node.js 26 oder neuer und die TypeScript-Bibliothek."],
				steps: [
					{
						title: "Einen Service anlegen",
						text: "Im Ordner `my-node` liegen jetzt das Programm (`main.ts`), seine Methoden (`methods.ts`), ein Test und in `node/` die Einstellungen des Knotens: Port und Rechte.",
					},
					{
						title: "Die Methoden schreiben",
						text: "Ersetze den Inhalt von `methods.ts`. `echo` ist ein Aufruf: eine Antwort je Aufruf. `count` ist eine Source: Sie sendet Items und dann ein Ergebnis. Die IDs 0 bis 7 gehören dem Protokoll. `describe` nennt Aufrufern Argumente und Ergebnis; der Knoten prüft jeden Aufruf daran, bevor dein Handler läuft. `desc` ist ein Text oder einer je Sprache: Wer die Methoden ansieht, bekommt den in seiner Sprache, sonst den englischen.",
					},
					{
						title: "Den Service starten",
						text: "`alligator dev` holt die Pakete, startet den Service und startet ihn nach jeder Änderung neu. Der Knoten bietet jetzt zwei eigene Methoden an.",
					},
					{
						title: "Die Methoden ansehen",
						text: "In einem zweiten Terminal im selben Ordner. `node connect` merkt sich den Knoten für diesen Ordner. `--schema` zeigt auch Argumente und Ergebnisse.",
					},
					{
						title: "Sie aufrufen",
						text: "Argumente sind JSON, wo es geht, sonst Text. Eine Source gibt ihre Items zeilenweise aus, dann ihr Ergebnis. Andere Peers rufen genauso über das Netz mit einem Token auf: siehe den ersten Knoten.",
					},
				],
				test: [
					{
						title: "Falsche Argumente werden abgelehnt",
						text: "`42` ist eine Zahl, kein Text, und `count` erlaubt höchstens 100: Der Knoten antwortet mit `400`, bevor der Handler läuft.",
					},
					{
						title: "Ein automatischer Test",
						text: "Ersetze auch den Inhalt von `methods.test.ts`. Der Test startet einen Knoten mit deinen Methoden und einen Aufrufer in einem Prozess, mit festen Testschlüsseln, und ruft sie über 127.0.0.1 auf.",
					},
				],
			},
			"methods-go": {
				title: "Methoden in Go",
				summary: "Ein Knoten in Go mit eigenen Methoden und Fehlercodes, aufgerufen mit dem Befehl und getestet mit go test.",
				goal: "Ein Go-Programm, das als Knoten zwei Methoden mit eigenem Fehlercode anbietet, aufgerufen von der Kommandozeile und geprüft mit `go test`.",
				sides: ["Befehl alligator", "Dein Go-Programm"],
				notes: ["", "", "", "dein eigener Fehlercode", "", "vom Schema, bevor dein Handler läuft"],
				intro: "In Go ist dein Programm der Knoten: Es lädt node.json und bietet eine Liste von Methoden an, jede ein Handler, der einen Context und die Anfrage bekommt.",
				needs: ["Den Befehl `alligator`.", "Go 1.27 oder neuer."],
				steps: [
					{ title: "Ein Projekt anlegen", text: "`go get alligator.is/go` fügt die Bibliothek hinzu (Paket `alligator`)." },
					{ title: "Einen Root und einen Knoten anlegen", text: "Wie beim ersten Knoten: ein Root und ein Knoten, der ihm vertraut." },
					{
						title: "Das Programm schreiben",
						text: "`add` und `div` nehmen zwei vorzeichenlose Zahlen; mit dem Schema in `Describe` lehnt der Knoten alles andere ab, bevor der Handler läuft. `div` gibt einen eigenen Fehler mit Code 1000 zurück. `RunNode` startet den Knoten aus node.json mit deinen Methoden. `desc` ist ein Text oder einer je Sprache: Wer die Methoden ansieht, bekommt den in seiner Sprache, sonst den englischen.",
					},
					{ title: "Es starten", text: "Das Programm zeigt seine Peer-ID und Adressen und läuft bis Strg+C." },
					{ title: "Die Methoden aufrufen", text: "In einem zweiten Terminal im selben Ordner, über die lokale Pipe bzw. den Socket." },
					{
						title: "Fehler und ihre Codes",
						text: "Ab 1000 sind es deine eigenen Codes. 400 kommt vom Schema, 404 heißt: Diese Methode gibt es nicht.",
					},
				],
				test: [
					{
						title: "Ein automatischer Test",
						text: "Zwei Knoten in einem Test, mit festen Testschlüsseln und ohne node.json: ein Anbieter mit deinen Methoden und ein Aufrufer.",
					},
				],
			},
			"methods-rust": {
				title: "Methoden in Rust",
				summary: "Ein Knoten in Rust auf Tokio mit eigenen Methoden und Fehlercodes, aufgerufen mit dem Befehl und getestet mit cargo test.",
				goal: "Ein Rust-Programm, das als Knoten zwei Methoden mit eigenem Fehlercode anbietet, aufgerufen von der Kommandozeile und geprüft mit `cargo test`.",
				sides: ["Befehl alligator", "Dein Rust-Programm"],
				notes: ["", "", "", "dein eigener Fehlercode", "", "vom Schema, bevor dein Handler läuft"],
				intro: "In Rust ist dein Programm der Knoten: Das Crate alligator-is (im Code `alligator`) lädt node.json und bietet deine Methoden mit asynchronen Handlern an.",
				needs: ["Den Befehl `alligator`.", "Rust 1.101 oder neuer."],
				steps: [
					{
						title: "Ein Projekt anlegen",
						text: "Neben der Bibliothek: Tokio für asynchronen Code und Strg+C, und `serde_json`, um das Schema als JSON zu schreiben.",
					},
					{ title: "Einen Root und einen Knoten anlegen", text: "Wie beim ersten Knoten: ein Root und ein Knoten, der ihm vertraut." },
					{
						title: "Das Programm schreiben",
						text: "`add` und `div` nehmen zwei vorzeichenlose Zahlen; mit dem Schema in `describe` lehnt der Knoten alles andere ab, bevor der Handler läuft. `div` gibt einen eigenen Fehler mit Code 1000 zurück. `run_node` startet den Knoten aus node.json mit deinen Methoden. `desc` ist ein Text oder einer je Sprache: Wer die Methoden ansieht, bekommt den in seiner Sprache, sonst den englischen.",
					},
					{ title: "Es starten", text: "Der erste Build dauert ein paar Minuten. Das Programm zeigt seine Peer-ID und Adressen und läuft bis Strg+C." },
					{ title: "Die Methoden aufrufen", text: "In einem zweiten Terminal im selben Ordner, über die lokale Pipe bzw. den Socket." },
					{
						title: "Fehler und ihre Codes",
						text: "Ab 1000 sind es deine eigenen Codes. 400 kommt vom Schema, 404 heißt: Diese Methode gibt es nicht.",
					},
				],
				test: [
					{
						title: "Ein automatischer Test",
						text: "Zwei Knoten in einem Test, mit festen Testschlüsseln und ohne node.json: ein Anbieter mit deinen Methoden und ein Aufrufer. `main.rs` meldet das Modul `tests` schon an.",
					},
				],
			},
			streams: {
				title: "Streams",
				summary: "Aufruf, Notify, Source, Sink und Duplex: je eine Methode jeder Art, aufgerufen von der Kommandozeile, mit Abbruch, Zeitlimit und Credits.",
				goal: "Je eine Methode jeder Art (Aufruf, Notify, Source, Sink, Duplex) und ein Gefühl dafür, wie Abbruch, Zeitlimit und Credits wirken.",
				sides: ["Befehl alligator", "Dein Service"],
				notes: [
					"Notify: keine Antwort",
					"",
					"Source: Der Knoten sendet …",
					"… dann das Ergebnis",
					"",
					"Sink: Du sendest …",
					"… der Knoten antwortet am Ende",
					"",
					"Duplex: Beide senden",
					"",
					"Strg+C bricht den Aufruf ab",
				],
				intro: "Jeder Aufruf hat Argumente und ein Ergebnis. Ein Stream schickt dazwischen Items: vom Knoten zu dir, von dir zum Knoten oder in beide Richtungen. Credits sorgen dafür, dass ein schneller Sender einen langsamen Empfänger nicht überflutet; jeder Aufruf lässt sich abbrechen und hat ein Zeitlimit.",
				needs: ["Den Befehl `alligator`.", "Node.js 26 oder neuer und die TypeScript-Bibliothek."],
				steps: [
					{
						title: "Das Beispiel des Repositorys ausführen",
						text: "Ein Programm mit Anbieter und Aufrufer, das alle fünf Arten nutzt. Dasselbe Beispiel gibt es in Rust (`cargo run --example streams`) und Go (`go run ./examples/streams` im Ordner `go`).",
					},
					{ title: "Einen Service anlegen", text: "Wie bei den Methoden in TypeScript." },
					{
						title: "Je eine Methode jeder Art schreiben",
						text: "Ersetze den Inhalt von `methods.ts`; der Test in `methods.test.ts` gehört zu den alten Methoden, lösche ihn. `kind` sagt, was fließt: ein Aufruf (Standard), Notify (keine Antwort), Source (der Knoten sendet Items), Sink (der Aufrufer sendet Items) oder Duplex (beide). `slow` hat eine Frist: `timeoutS: 2`. Was eine Methode mit `console.log` schreibt, erscheint im Terminal des Services.",
					},
					{ title: "Den Service starten", text: "`alligator run` startet ihn einmal, ohne auf Änderungen zu achten." },
					{
						title: "Aufruf und Notify",
						text: "In einem zweiten Terminal. Ein Notify bekommt keine Antwort; seine Zeile erscheint in Terminal 1: `log: hello without reply`.",
					},
					{ title: "Source", text: "Der Knoten sendet die Items; der Befehl gibt jedes auf einer Zeile aus, dann das Ergebnis." },
					{
						title: "Sink",
						text: "Der Befehl sendet jede Zeile seiner Eingabe als Item, hier die Zahlen 1 bis 100, und gibt das Ergebnis aus.",
					},
					{ title: "Duplex", text: "Beide senden: Jeder Text geht hinein, kommt in Großbuchstaben zurück, und das Ergebnis zählt sie." },
					{
						title: "Abbrechen",
						text: "Starte eine langsame Source (500 ms zwischen den Items) und drücke Strg+C in Terminal 2. Der Befehl sendet CANCEL (499), der Knoten beendet den Handler; Terminal 1 zeigt `count: cancelled by the caller`.",
					},
					{
						title: "Zeitlimit",
						text: "`slow` darf höchstens 2 Sekunden brauchen. Danach beendet der Knoten den Aufruf mit `504`.",
					},
					{
						title: "Credits",
						text: "Jede Richtung eines Streams beginnt mit 16 Credits; der Leser gibt weitere frei, während er die Items abarbeitet. Dieses Programm liest alle 100 ms ein Item und zeigt, dass der schnelle Sender wartet.",
					},
				],
				test: [
					{
						title: "Fehlerfälle",
						text: "Ein falsches Argument, ein fehlendes Argument und eine unbekannte Methode:",
					},
				],
			},
			invitations: {
				title: "Einladungen",
				summary: "Einem anderen Gerät Rechte mit einer Einladung geben statt Tokens zu kopieren, sie richtig weitergeben und widerrufen.",
				goal: "Einen Laptop, der deinen Service aufrufen darf, ohne dass du eine Datei kopiert hast, eine Einladung, die über ein Relay auch hinter Routern funktioniert, und den Widerruf.",
				sides: ["Du (Terminal 2)", "Service greeter", "Laptop (Terminal 3)"],
				notes: [
					"Einladung mit Einmal-Code",
					"als Text, QR-Code oder Link",
					"löst die Einladung ein",
					"Token für die Gruppe users",
					"erlaubt über die Gruppe users",
					"",
				],
				intro: "Eine Einladung (`ali1…`, auch als QR-Code oder Link `alligator://invite/…`) enthält einen Einmal-Code. Das Gerät, das sie einlöst, bekommt die Rechte der gewählten Gruppen.",
				needs: ["Den Befehl `alligator`.", "Das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, in einer der drei Sprachen."],
				steps: [
					{
						title: "Ansehen, was vorbereitet ist",
						text: "Beides hat `alligator new service` schon geschrieben: Eine Einladung darf die Gruppe `users` vergeben, und Mitglieder von `users` dürfen jede Methode aufrufen, die mit `greeter.` beginnt. Zuerst ist niemand in der Gruppe. Einen Root von dir braucht der Service dafür nicht: Für die Tokens, die er vergibt, legt er einen eigenen an.",
					},
					{ title: "Den Service starten", text: "`alligator run` baut den Service und startet ihn einmal; `alligator dev` geht auch." },
					{
						title: "Eine Einladung erzeugen",
						text: "In einem zweiten Terminal. `node connect` merkt sich den Service, darum brauchen die nächsten Befehle kein `--node`. `--net` legt den App-Key in die Einladung. Sie lässt sich einmal innerhalb von 24 Stunden einlösen; der Code steht nur in diesem Text. Gib sie als QR-Code vom Bildschirm weiter (`--qr`) oder über einen Messenger mit Ende-zu-Ende-Verschlüsselung, an einen Server über SSH, nicht per E-Mail oder SMS: Wer sie unterwegs liest, kann sie einlösen, und wer sie austauscht, bleibt unbemerkt. Willst du jede Einlösung selbst zulassen, nimm `--confirm` dazu und antworte in `alligator invite confirm`.",
					},
					{
						title: "Sie auf dem anderen Gerät annehmen",
						text: "In einem dritten Terminal, im Ordner über `my-stack`. Auf einem echten zweiten Computer geht es genauso, sobald der Service statt auf 127.0.0.1 auf einer Adresse lauscht, die dieser erreicht. `node init --invite` legt einen Knoten mit dem App-Key aus der Einladung an und löst sie ein. Der Laptop hält danach in `laptop/held/` ein Token für die Gruppe `users`; Programme mit diesem Knoten nutzen es, wenn sie den Service aufrufen. Ohne `--listen` ruft dieser Knoten nur andere auf und ist selbst nicht erreichbar.",
					},
					{
						title: "Eigene Geräte",
						text: "`--device` lädt ein eigenes Gerät ein: Beide Knoten tauschen ihre Einladungs-Roots aus und dürfen die Gruppen des anderen aufrufen. Darum bekommt dieser mit `--listen` eine Adresse. Beim Annehmen bestätigst du mit `--device`, dass die Einladung von deinem eigenen Gerät kommt. Gib eine solche Einladung besonders vorsichtig weiter: Das Gerät darf alles, was deine anderen Geräte dürfen.",
					},
					{
						title: "Hinter einem Router: ein Relay",
						text: "Erreicht das andere Gerät deinen Service nicht, weil er hinter einem Router steht, hilft ein Relay: ein Knoten auf einem Rechner mit öffentlicher Adresse, über den beide verbinden. `serve` schaltet es ein. Das Relay gehört zum selben Netz, darum bekommt es die Datei `app.key`. Mit `guests` dürfen auch Geräte ohne Recht am Relay kurz verbinden; dann genügt ihnen die Einladung. Jede solche Verbindung endet nach 3 Minuten oder 256 KiB, und das Relay trägt dann auch Verkehr von Unbekannten. Ohne `guests` braucht jedes Gerät dort ein Token, sonst meldet das Annehmen, dass das Relay keine Gäste durchlässt.",
					},
					{
						title: "Den Service anmelden",
						text: "Der Service braucht am Relay ein Recht, darum das Token; `tokens put` legt es in seinen Ordner `held/`. Nach einem Neustart hält er die Verbindung zum Relay. Nach dem Annehmen suchen beide Seiten einen direkten Weg und brauchen das Relay dann nicht mehr. Das gelingt nicht hinter jedem Router: Soll ein Gerät dauerhaft über das Relay arbeiten, gib auch ihm ein Token, mit `--right node.relay.connect`.",
					},
					{
						title: "Über das Relay einladen",
						text: "Neue Einladungen enthalten jetzt die Adresse des Relays. Lass dabei `--net` und `--device` weg: Eine Einladung hat höchstens 300 Zeichen, und mit dem App-Key ist im Profil `pq` kein Platz mehr für diese Adresse. Das andere Gerät bekommt den App-Key darum bei `node init` und nimmt danach an. Dafür braucht es die Datei `app.key`; schicke sie nur auf einem sicheren Weg.",
					},
				],
				test: [
					{ title: "Die Einladungen auflisten", text: "Die Liste zeigt, wer welche Einladung eingelöst hat." },
					{
						title: "Den Service vom Laptop aus aufrufen",
						text: "In Terminal 3: `--as laptop` ruft mit der Identität des Laptops und dem Token aus `laptop/held/`. Die Peer-ID des Services steht oben nach `from`.",
					},
					{ title: "Sie widerrufen", text: "Das Token des Laptops gilt sofort nicht mehr: Derselbe Aufruf aus Terminal 3 scheitert jetzt." },
				],
			},
			"several-services": {
				title: "Mehrere Services in einem Projekt",
				summary: "Einen Service einen anderen aufrufen lassen: mit einem Befehl erlauben, beim Namen aufrufen, wieder zurücknehmen.",
				goal: "Zwei Services, von denen genau einer den anderen aufrufen darf, beim Namen und mit einem Token, das du verlängern und zurücknehmen kannst.",
				sides: ["Du", "guests", "greeter"],
				notes: ["Token: guests darf greeter.* aufrufen", "", "beim Namen, mit dem Token", "", "", "", "nicht in die andere Richtung"],
				intro: "Die Services eines Projekts dürfen einander nicht einfach aufrufen. Du erlaubst jedes Paar mit einem Befehl. Bricht jemand in einen Service ein, kommt er so nur an die Services, die dieser aufrufen durfte. Hier fragt ein neuer Service `guests` den `greeter` aus „Erste Schritte“.",
				needs: [
					"Den Befehl `alligator` und das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, in einer beliebigen Sprache.",
					"Rust ab 1.101 für den neuen Service. Der Code für Go und TypeScript steht in Schritt 6.",
				],
				steps: [
					{
						title: "Den zweiten Service anlegen",
						text: "`guests` bekommt einen eigenen Ordner, einen eigenen Port und eigene Einstellungen.",
					},
					{
						title: "Den Aufruf erlauben",
						text: "Zuerst der Service, der aufruft, dann der, der aufgerufen wird. Der Befehl fragt nach der Passphrase des Netzes `dev`. `guests` bekommt ein Token für alle Methoden, die mit `greeter.` beginnen, und für nichts anderes.",
					},
					{
						title: "Was sich geändert hat",
						text: "`greeter` steht jetzt unter `peers` in den Einstellungen von `guests`, mit Peer-ID und Adresse in einem Text. In deinem Code reicht deshalb der Name. Das Token liegt im Ordner `held`; es landet nie in Git.",
					},
					{
						title: "Den anderen Service aufrufen",
						text: "`named_peer` macht aus dem Namen die Peer-ID. `node_call` verbindet sich bei Bedarf und ruft die Methode auf. Beide brauchen den laufenden Knoten; `main.rs` legt ihn in `NODE` ab.",
					},
					{
						title: "Beide starten",
						text: "Läuft `alligator dev` noch, dann beende es zuerst mit Strg+C, damit es den neuen Service findet.",
					},
					{
						title: "Dasselbe in Go oder TypeScript",
						text: "Hast du `guests` mit `--lang go` oder `--lang ts` angelegt, ist das der Code statt Schritt 4.",
					},
					{
						title: "Das Token verlängern",
						text: "Ein Token gilt höchstens 90 Tage. Derselbe Befehl ersetzt es durch ein neues. Starte danach `guests` neu: Ein Service liest seine Tokens beim Start. Ohne gültiges Token endet ein Aufruf nach rund zehn Sekunden mit dem Code 502.",
					},
					{
						title: "Sehen, wer wen aufrufen darf",
						text: "Je Netz zeigt die Liste jede Erlaubnis und wie lange sie noch gilt; ab 14 Tagen vor dem Ablauf zählt sie die Tage. Darunter stehen die Rechte der Gruppen. In die Gruppe `users` kommt man mit einer Einladung. Dafür muss kein Service laufen.",
					},
					{
						title: "Auf Servern",
						text: "In einem Netz für Server legt jeder Service seinen Schlüssel dort an, dein Rechner kennt ihn also nicht. Starte beide Services auf ihren Servern; jeder zeigt seine Peer-ID. Trage sie einmal ein, bei `greeter` mit der Adresse seines Servers. Kopiere nach `allow` die `node.json` und den Ordner `held` aus `networks/prod/guests` auf den Server von `guests` und starte ihn neu. Diesen Schritt haben wir mit beiden Services auf einem Rechner ausprobiert, nicht mit zwei Servern.",
					},
				],
				test: [
					{
						title: "Aufrufen",
						text: "In einem zweiten Terminal im Ordner `my-stack`: `guests` fragt `greeter` und hängt eigene Worte an.",
					},
					{
						title: "Alles andere bleibt verboten",
						text: "`--as` ruft mit dem Schlüssel und den Tokens eines Service auf. `guests` darf die Methoden von `greeter` aufrufen, aber nicht seine Verwaltung. Die Peer-ID ist die von `greeter` aus der Ausgabe von `alligator dev`.",
					},
					{
						title: "Nicht in die andere Richtung",
						text: "`greeter` hat kein Recht bekommen, `guests` aufzurufen. Die Peer-ID ist hier die von `guests`.",
					},
					{
						title: "Die Erlaubnis zurücknehmen",
						text: "`deny` widerruft jedes Token, das es für diese Erlaubnis je gab, auch verlängerte und Kopien davon, und nimmt den Namen aus den Einstellungen von `guests`. Die Methode `guests.welcome` schlägt jetzt fehl: zuerst mit 403 und, sobald `alligator dev` `guests` neu gestartet hat, mit 500, weil es den Namen nicht mehr kennt. Ein Verbot auf Dauer ist das nicht: Rechte aus anderen Tokens und aus Einladungen bleiben. Mit `alligator allow guests greeter` erlaubst du es wieder. Bei Services auf Servern sagt `deny`, welche Dateien wohin gehören; bis dahin gelten die alten Tokens dort noch.",
					},
				],
			},
			docker: {
				title: "Ein Service in Docker",
				summary: "Einen Service als Container bauen, starten und einem anderen Rechner den Aufruf erlauben.",
				goal: "Einen Service als Docker-Container, dessen Schlüssel außerhalb des Images liegt, und einen anderen Rechner, der genau seine Methoden aufrufen darf.",
				sides: ["Root prod", "Aufrufer", "Container greeter"],
				notes: ["darf greeter.* aufrufen, höchstens 90 Tage", "über Port 4100", "", "", "nicht im Token"],
				intro: "Ein Service braucht zum Laufen zwei Dinge: sein Programm und den Ordner mit seinen Einstellungen. Das Programm kommt in ein Docker-Image, den Ordner bindest du von außen ein. So steckt nie ein Schlüssel im Image, und du kannst dasselbe Image in jedem Netz benutzen.",
				needs: [
					"Den Befehl `alligator` und Docker.",
					"Das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, mindestens einmal mit `alligator dev` gestartet. Dabei entsteht die Datei mit den genauen Paketversionen, die das Dockerfile braucht.",
				],
				steps: [
					{
						title: "Ein Netz für den Server anlegen",
						text: "Das Netz `dev` ist nur für deinen Rechner. Für den echten Betrieb legst du ein eigenes an, mit eigenem Root und eigener Passphrase. Dein Service bekommt darin gleich seine Einstellungen; er lauscht dort auf allen Adressen statt nur auf 127.0.0.1. Der App-Key des Netzes ist zufällig und steht in `app.key`. Git nimmt diese Datei nicht: Sichere sie zusammen mit dem Root.",
					},
					{
						title: "Das Image bauen",
						text: "Das `Dockerfile` hat `alligator new service` schon angelegt. Es baut in einem ersten Container und legt nur das fertige Programm ins Image. Auf deinem Server brauchst du deshalb weder Rust noch Go.",
					},
					{
						title: "Den Container starten",
						text: "`-v` bindet den Ordner mit den Einstellungen als `/node` ein. Beim ersten Start legt der Service dort seinen Schlüssel an. Bewahre den Ordner auf: Ohne ihn hätte der Service beim nächsten Start eine neue Peer-ID. Unter Linux muss der Benutzer 1000 hineinschreiben dürfen; hast du eine andere Benutzernummer, dann vorher `sudo chown -R 1000 networks/prod/greeter`.",
					},
					{
						title: "Der andere Rechner bekommt eine Identität",
						text: "Noch darf niemand den Service aufrufen. Der Aufrufer zeigt zuerst, wer er ist. Hier spielen wir ihn in einem zweiten Terminal, in einem Ordner außerhalb des Projekts.",
					},
					{
						title: "Ihm ein Recht geben",
						text: "Dieses Token erlaubt genau diesem Aufrufer alle Methoden, die mit `greeter.` anfangen, und sonst nichts. Es gilt höchstens 90 Tage. Unterschrieben wird es mit dem Root des Netzes `prod`; der Befehl fragt nach dessen Passphrase.",
					},
					{
						title: "Verbinden",
						text: "Kopiere `greeter.token` und `networks/prod/app.key` in den Ordner des Aufrufers. Die Peer-ID steht in der Ausgabe des Containers. `node connect` merkt sich alles, danach genügt der Name der Methode.",
					},
					{
						title: "Mit Docker Compose",
						text: "Statt der langen Befehle beschreibst du alles in einer Datei neben `project.json`. Weitere Services kommen einfach dazu, jeder mit seinem Port und seinem Ordner.",
					},
					{
						title: "Auf den echten Server",
						text: "Dorthin bringst du das Image (zum Beispiel über eine Registry) und den Ordner `networks/prod/greeter`; darin liegt auch der App-Key. Öffne den Port 4100 in der Firewall und verbinde dich mit der Adresse des Servers statt mit 127.0.0.1. Der Root bleibt bei dir.",
					},
				],
				test: [
					{
						title: "Aufrufen",
						text: "Die erlaubte Methode antwortet, jede andere lehnt der Service ab.",
					},
					{
						title: "Neu starten",
						text: "Die Peer-ID bleibt gleich, weil der Schlüssel im Ordner liegt.",
					},
					{
						title: "Beenden",
						text: "Der Service schließt seine Verbindungen und ist in unter einer Sekunde weg.",
					},
				],
			},
			kubernetes: {
				title: "Mehrere Instanzen in Kubernetes",
				summary: "Einen Service mehrfach hinter einer Adresse betreiben und automatisch skalieren.",
				goal: "Einen Service in mehreren Instanzen hinter einer Adresse, der mit der Last wächst und ohne Unterbrechung eine neue Version bekommt.",
				sides: ["Aufrufer", "Load Balancer", "Instanz 1", "Instanz 2"],
				notes: ["eine Adresse, eine Peer-ID", "", "nächste Verbindung", "landet vielleicht bei einer anderen Instanz", "derselbe Schlüssel, dieselbe Antwort"],
				intro: "Alle Instanzen teilen sich einen Schlüssel. Nach außen sind sie dadurch ein einziger Knoten mit einer Peer-ID und einer Adresse, und Kubernetes darf Instanzen starten und beenden, wie es will. Das passt für Services, die nichts bei sich speichern, zum Beispiel zum Umwandeln oder Rechnen.",
				needs: [
					"Die Anleitung „Ein Service in Docker“: das Netz `prod`, den Schlüssel in `networks/prod/greeter` und den Ordner des Aufrufers mit Token und App-Key.",
					"Den Befehl in einer Version nach `2.0.0-alpha.1`. Der Befehl aus der App `0.1.0` (Releases auf GitHub) ist neu genug, oder du baust ihn aus dem Repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.",
					"Einen Kubernetes-Cluster ab Version 1.30 und `kubectl`. Zum Ausprobieren reicht der Cluster in Docker Desktop.",
				],
				steps: [
					{
						title: "Die Grenzen pro IP erhöhen",
						text: "Ein Knoten begrenzt, wie viel von einer einzelnen IP-Adresse kommt. Hinter Kubernetes sieht er oft alle Aufrufer unter derselben Adresse und würde nach wenigen Aufrufen dichtmachen. Ergänze deshalb `limits`; die Werte sind ein Anfang, passe sie an deine Last an. `closeWaitS` legt fest, wie viele Sekunden ein laufender Aufruf noch bekommt, wenn Kubernetes eine Instanz beendet; ohne den Eintrag sind es zwei.",
					},
					{
						title: "Das Image bauen",
						text: "Ein echter Cluster holt das Image aus einer Registry: Gib ihm dann einen Namen wie `registry.example.com/greeter:1`, lade es mit `docker push` hoch und trage den Namen in `greeter.yaml` ein.",
					},
					{
						title: "Einstellungen und Schlüssel hinterlegen",
						text: "Das Secret enthält `node.json`, `access.datalog`, `app.key` und `node.seed`. Änderst du später eine Datei, legst du es neu an und startest die Instanzen mit `kubectl rollout restart deployment/greeter` neu. Das zweite Secret ist noch leer: Dort kommen später widerrufene Tokens hinein. Hast du den Netzschlüssel erneuert, liegt `renewals.key` im selben Ordner und kommt so mit ins Secret.",
					},
					{
						title: "Die Beschreibung schreiben",
						text: "Zwei Instanzen, davor ein Load Balancer. Der kleine Vorlauf-Container kopiert die Einstellungen, weil der Knoten in seinen Ordner schreibt und ein Secret nur lesbar ist. `preStop` wartet acht Sekunden vor dem Beenden, damit kein Aufruf verloren geht. `terminationGracePeriodSeconds` muss länger sein als diese acht Sekunden und `closeWaitS` zusammen, sonst beendet Kubernetes die Instanz mitten in einem Aufruf.",
					},
					{
						title: "Starten",
						text: "Unter `EXTERNAL-IP` steht die Adresse für deine Aufrufer. In Docker Desktop nimmst du 127.0.0.1.",
					},
					{
						title: "Automatisch skalieren",
						text: "Kubernetes startet weitere Instanzen, wenn die CPU im Mittel über 70 % liegt, hier höchstens zehn. Dein Cluster braucht dafür den Metrics Server. Diese Datei haben wir nur vom Cluster prüfen lassen, nicht unter Last ausprobiert.",
					},
					{
						title: "Eine neue Version ausrollen",
						text: "Kubernetes tauscht die Instanzen nacheinander aus, der Service bleibt dabei erreichbar.",
					},
					{
						title: "Ein Token widerrufen",
						text: "Zum Beispiel, wenn ein Rechner mit einem Token verloren geht. Der Befehl schreibt alle Widerrufe deines Roots in den Ordner von `greeter`; von dort kommen sie ins Secret, und nach dem Neustart kennt sie jede Instanz, auch jede spätere. `alligator node revocations put` reicht hier nicht: Es erreicht nur eine Instanz, und deren Ordner ist nach einem Neustart leer. Hast du nur noch die Revocation-ID aus `alligator token show`, gib sie statt der Datei an. In ein Secret passen knapp 300 Widerrufe.",
					},
					{
						title: "Jede Instanz mit eigenem Schlüssel",
						text: "Sollen sich die Instanzen gegenseitig aufrufen oder eigene Daten behalten, dann nimm statt `greeter.yaml` dieses StatefulSet. Jede Instanz macht sich beim ersten Start einen eigenen Schlüssel und behält ihn in ihrem Volume. `dht` schaltet die DHT ein, ein gemeinsames Adressbuch der Instanzen: Damit finden sie einander über die Peer-ID, auch wenn sich ihre IP ändert. Die ersten Kontakte nennt ihnen der Name `greeter-peers`.",
					},
					{
						title: "Die Instanzen starten",
						text: "Nimm `node.seed` nicht in dieses Secret, sonst hätten alle denselben Schlüssel. `app.key` gehört hinein, denn alle sind im selben Netz, und nach einer Erneuerung des Netzschlüssels ebenso `renewals.key`. Die Widerrufe kommen aus demselben Secret wie oben; nach einer Änderung startest du mit `kubectl rollout restart statefulset/greeter-peers` neu. Prüfe für die Bereitschaft nur den Port, nicht die DHT, und lass `publishNotReadyAddresses: true` und `podManagementPolicy: Parallel` stehen: Sonst warten die Instanzen beim ersten Start aufeinander, im schlimmsten Fall für immer. Mit einem Token für `admin.` zeigt dir `alligator node dht lookup <peer-id>`, welche Adresse die DHT nennt.",
					},
					{
						title: "Gut zu wissen",
						text: "Eine Verbindung bleibt bei ihrer Instanz; verteilt wird erst bei der nächsten. Einladungen, Widerrufe und Änderungen über `alligator node …` gelten nur in der Instanz, die sie bekommt: Nimm hier Tokens vom Root und ändere die Dateien. Braucht jede Instanz eigene Daten, dann nimm das StatefulSet von oben; jede hat dann einen eigenen Schlüssel und eine eigene Peer-ID. Das gilt auch, wenn dein Service selbst andere Knoten aufruft: Zwei Aufrufer mit demselben Schlüssel verdrängen sich dort gegenseitig, und Aufrufe scheitern.",
					},
				],
				test: [
					{
						title: "Aufrufen",
						text: "Mit dem Token und dem App-Key aus der Docker-Anleitung. Die Peer-ID ist dieselbe wie dort.",
					},
					{
						title: "Von Hand skalieren",
						text: "Alle vier Instanzen antworten unter derselben Adresse. Läuft der Autoscaler, ändert er die Anzahl danach wieder.",
					},
					{
						title: "Aufräumen",
						text: "Damit verschwinden die Instanzen, die Adresse und die Secrets. Der Schlüssel in `networks/prod/greeter` bleibt.",
					},
					{
						title: "Das StatefulSet aufräumen",
						text: "Nur nötig, wenn du es gestartet hast. Die Volumes löschst du einzeln, und mit ihnen verschwinden die Schlüssel der Instanzen.",
					},
				],
			},
			privacy: {
				title: "Datenschutz: Fristen, Auskunft, Löschen",
				summary: "Sehen, was ein Knoten über andere aufschreibt, die Fristen einstellen, Auskunft geben und löschen.",
				goal: "Einen Knoten, dessen Log so lange bleibt, wie du es brauchst, und die zwei Befehle für den Fall, dass jemand nach seinen Daten fragt.",
				sides: ["Du am Rechner des Knotens", "Knoten", "Zweites Gerät"],
				notes: ["neue Fristen, ab dem nächsten Start", "", "alles zu dieser Peer-ID", "löschen, was nicht bleiben muss", "", "dasselbe über das Netz", "nur am Knoten selbst"],
				intro: "Ein Knoten führt ein Audit-Log: abgelehnte Aufrufe, ungültige Tokens, abgewiesene Verbindungen und Fehler. Darin stehen Pseudonyme statt Peer-IDs, manchmal eine IP-Adresse, nie der Inhalt eines Aufrufs. Auch das können Daten über Menschen sein. Hier siehst du, was der Knoten aufschreibt, wie lange es bleibt und wie du antwortest, wenn jemand Auskunft oder Löschung verlangt.",
				needs: ["Die Anleitung „Dein erster Knoten“: der Knoten in `first-node` läuft in Terminal 1, das zweite Gerät hat ihn schon einmal aufgerufen."],
				steps: [
					{
						title: "Ansehen, was im Log steht",
						text: "Jede Zeile: Zeit, Art, Pseudonym des Peers und worum es ging. Die IP-Adresse steht nur bei Verbindungen dabei. Das Log liegt in `audit/` neben node.json; nach 7 Tagen kürzt der Knoten die IP-Adressen, nach 30 Tagen löscht er die Einträge. In der App siehst du dasselbe unter „Log“.",
					},
					{
						title: "Die Fristen einstellen",
						text: "Brauchst du andere, setzt du sie in Tagen: `log.keepDays` (1 bis 730) für den ganzen Eintrag, `log.ipDays` (0 bis 730, höchstens so viel wie `keepDays`) für die volle IP-Adresse; 0 kürzt sie schon beim Schreiben. Danach startest du den Knoten in Terminal 1 neu. Länger aufbewahren heißt mehr Daten über andere: Für mehr als 30 Tage brauchst du einen Grund (DSGVO, DSG). Kürzere Fristen löschen beim nächsten Start, was älter ist; längere holen nichts zurück. In der App sind es zwei Regler in den Einstellungen des Knotens.",
					},
					{
						title: "Auskunft geben",
						text: "Fragt jemand, was du über ihn hast, brauchst du seine Peer-ID. Der Befehl gibt alles als JSON aus, was dieser Knoten dazu gespeichert hat: Einträge im Log, Tokens, Schlüssel, Einladungen, Adressen und offene Verbindungen. Mehrere Knoten fragst du einzeln.",
					},
					{
						title: "Löschen",
						text: "`deleted` zählt, was weg ist, `retained`, was bleibt. Die Einträge im Log bleiben bis zum Ende ihrer Frist, weil sie der Sicherheit dienen; `log-until` sagt, wann der letzte geht (Millisekunden seit 1970). Mit dem Token ist auch der Zugang weg, bis das Gerät es wieder vorlegt. Soll es das nicht mehr können, widerrufe das Token.",
					},
					{
						title: "Zugriffe mitschreiben, nur wenn du es musst",
						text: "Von sich aus schreibt der Knoten nicht auf, wer verbunden war und was aufgerufen wurde. Musst du das belegen können, etwa bei Gesundheitsdaten, schaltest du es mit `log.access` ein und startest den Knoten neu. `open` steht für eine Verbindung, `call` für einen Aufruf mit dem Namen der Methode, nie mit dem Inhalt. Die zwei Zeilen mit `local` und `admin.log` bist du selbst. Das sind viel mehr Daten über andere: Sag den Leuten, dass du es tust. Für diese Einträge gelten dieselben Fristen, und sie verdrängen keine abgelehnten Aufrufe. Aus geht es mit `log.access=false`; in der App ist es ein Schalter unter den beiden Reglern.",
					},
					{
						title: "Übersicht für dein Verzeichnis",
						text: "Viele Firmen müssen aufschreiben, welche Daten sie wofür verarbeiten (Art. 30 DSGVO, Art. 12 DSG). `alligator privacy report` liefert die Grundlage: je Knoten, was er speichert, wo, wie lange und wer es bekommt. Der Befehl liest nur node.json, der Knoten muss dafür nicht laufen; in einem Projekt nimmt er alle Knoten. Zweck, Rechtsgrund und Verantwortliche kennst nur du, dafür stehen Lücken am Anfang. Schlüssel, Tokens und Peer-IDs kommen nie vor. Mit `--json` können Programme sie lesen.",
					},
				],
				test: [
					{
						title: "Über das Netz geht es nicht",
						text: "Wer einen Knoten aus der Ferne übernimmt, könnte sonst mit einer kurzen Frist seine Spuren löschen lassen. Probier es aus: Der Knoten erlaubt die Verwaltung aus der Ferne, das zweite Gerät hat sogar das Recht dazu, und trotzdem lehnt der Knoten neue Fristen ab. Starte ihn dazwischen in Terminal 1 neu.",
					},
					{
						title: "Der Versuch steht im Log",
						text: "Danach stellst du die Verwaltung aus der Ferne wieder ab.",
					},
				],
			},
			performance: {
				title: "Messwerte: Alligator und HTTPS",
				summary: "Dieselben Aufrufe über Alligator und über HTTPS, gemessen auf demselben Rechner.",
				goal: "Die Messwerte von Alligator und HTTPS nebeneinander, und das Programm, mit dem du sie auf deinem Rechner misst.",
				sides: ["Aufrufer", "Knoten", "HTTPS-Server"],
				notes: ["ein kurzer Text hin", "… und zurück", "", "dasselbe über HTTPS", ""],
				intro: "Wie viele Aufrufe schafft ein Knoten? Ein Programm im Repository misst es und macht dieselben Aufrufe auch über HTTPS, damit du die Zahlen einordnen kannst. Verglichen wird nur der Aufruf selbst über eine direkte, verschlüsselte Verbindung. Andere Knoten zu finden und der Weg durch Router oder über ein Relay gehören nicht dazu.",
				needs: ["Zum Selbermessen: Rust 1.101 und Go 1.27 oder neuer."],
				charts: [
					{ title: "Ein Aufruf nach dem anderen", text: "Aufrufe pro Sekunde. Jeder startet nach der Antwort auf den vorigen.", unit: "/s" },
					{ title: "64 Aufrufe zugleich", text: "Aufrufe pro Sekunde. Alligator und HTTP/2 nehmen dafür eine Verbindung, HTTP/1.1 öffnet 64.", unit: "/s" },
					{ title: "Antwortzeit bei 64 Aufrufen zugleich", text: "Millisekunden, weniger ist schneller. Erster Wert: So schnell kam die Hälfte der Antworten. Zweiter: So schnell kamen 99 von 100.", unit: " ms" },
					{ title: "Durchsatz", text: "So viele Daten gehen pro Sekunde über eine Verbindung, in Stücken von 60 KiB. Bei Alligator ist das ein Stream.", unit: " MB/s" },
					{ title: "Neue Verbindung mit einem Aufruf", text: "Millisekunden, weniger ist schneller. Bei Alligator (Profil `pq`) prüfen beide Seiten einander, bei HTTPS prüft nur der Aufrufer den Server.", unit: " ms" },
				],
				steps: [
					{ title: "Alles messen", text: "Hol dir das Repository. Das Programm baut zuerst, was es braucht, und misst dann etwa 12 Minuten. Jede Messung läuft dreimal, es gilt der mittlere Wert. Lass nebenher nichts Schweres laufen. Deine Werte sind andere: Sie hängen vom Rechner ab." },
					{ title: "Nur einen Teil messen", text: "`--only` wählt die Sprachen, `https` darin nimmt HTTPS dazu. `--what` wählt die Messung: `one`, `many`, `data` oder `dial`." },
				],
				test: [
					{ title: "Kurz ausprobieren", text: "Mit `--quick` läuft jede Messung nur einmal und kurz. Das zeigt, dass alles läuft; die Werte zählen nicht." },
				],
			},
			"load-balancing": {
				title: "Lastverteilung",
				summary: "Drei Knoten bieten dieselbe Methode an; Aufrufe gehen an den mit dem meisten Platz, an eine Gruppe oder an eine Zone.",
				goal: "Drei Knoten mit derselben Methode und Aufrufe, die an den freiesten gehen, sich auf eine Zone beschränken lassen und den Ausfall eines Knotens überstehen.",
				sides: ["Aufrufer", "a", "b", "c"],
				notes: ["a hat am meisten Platz", "", "mit --group zone:de: nur c", "", "a fällt aus", "b übernimmt", ""],
				intro: "Knoten können melden, wie ausgelastet sie sind. Ein Aufruf, den mehrere Knoten annehmen könnten, geht dann an den mit dem meisten Platz. Du kannst dazu sagen, was der Aufruf braucht, etwa eine GPU, und ihn auf eine Gruppe von Knoten beschränken, zum Beispiel auf eine Zone wie `zone:ch`.",
				needs: ["Den Befehl `alligator`.", "Node.js 26 oder neuer und die TypeScript-Bibliothek."],
				steps: [
					{
						title: "Einen Service und einen Root anlegen",
						text: "Das Programm, das `alligator new service` schreibt, startet einen Knoten. Hier läuft es dreimal, jedes Mal mit anderen Einstellungen; der vorbereitete Ordner `node` bleibt ungenutzt.",
					},
					{ title: "Drei Knoten anlegen", text: "Derselbe Root, je ein Ordner und ein Port. Der erste Knoten macht einen zufälligen App-Key; die anderen bekommen ihn aus seiner Datei `a/app.key`." },
					{
						title: "Lastmeldungen einschalten",
						text: "Trage `\"load\": true` in `a/node.json`, `b/node.json` und `c/node.json` ein. Ohne das meldet ein Knoten nichts.",
					},
					{
						title: "Die Methode schreiben",
						text: "Ersetze den Inhalt von `methods.ts`. Die Methode ist auf jedem Knoten dieselbe; sie antwortet mit dem Namen des Ordners ihres Knotens.",
					},
					{
						title: "Die drei Knoten starten",
						text: "Je ein Terminal, alle im Ordner `lb`. `alligator run` startet einen Service mit dem einen Ordner, in dem seine Einstellungen liegen. Für mehrere Knoten startest du das Programm selbst und gibst ihm den Pfad der jeweiligen `node.json`.",
					},
					{
						title: "Die Rangfolge ansehen",
						text: "In einem vierten Terminal. `--candidates` zeigt, in welcher Reihenfolge die Knoten gewählt würden, und warum: Kosten, freier Anteil, offene Aufrufe, CPU, RAM, Bandbreite, Gruppen. Peer-IDs sind auf die ersten und letzten sechs Zeichen gekürzt; offene Aufrufe zählen nur laufende Aufrufe der Anwendung, nicht diese Abfrage.",
					},
					{
						title: "Aufrufe verteilen",
						text: "`cost` (Standard) wählt nach Last, `roundRobin` reihum, `key` schickt denselben Schlüssel an denselben Knoten.",
					},
					{
						title: "Sagen, was der Aufruf braucht",
						text: "`must` nennt, was ein Knoten haben muss, `should`, was besser wäre, und `important`, was beim Vergleich am meisten zählt. Hier hat kein Knoten eine GPU, also findet sich kein Anbieter (503).",
					},
					{
						title: "Die Wahl auf eine Zone beschränken",
						text: "Eine Zone ist eine Gruppe, die der Knoten mit einem Token vom Root belegt. Nimm die Peer-ID jedes Knotens aus `node status`, stelle die Tokens aus und lege sie in die Knoten; danach beschränkt `--group` die Wahl.",
					},
				],
				test: [
					{
						title: "Ein Knoten fällt aus",
						text: "Drücke Strg+C in Terminal 1 (Knoten a): Die Aufrufe gehen an b und c.",
					},
				],
			},
			"port-forwarding": {
				title: "Ports weiterleiten: SSH und andere Programme",
				summary: "Ein Programm, das Alligator nicht kennt, über einen Knoten erreichen: SSH, eine Datenbank, ein Webserver im Heimnetz.",
				goal: "Eine SSH-Anmeldung, die durch deinen Knoten läuft, ohne dass der Port von SSH im Netz offen ist, und ein Token, das nur dafür gilt.",
				sides: ["SSH-Programm", "Zweites Gerät", "Knoten", "SSH-Server"],
				notes: ["nur auf diesem Rechner", "mit dem Token für „ssh“", "der Knoten verbindet", "die Bytes von SSH", "", "ein anderes Ziel", "nicht im Token: abgelehnt"],
				intro: "Ein Knoten kann seine Peers zu Programmen führen, die auf seinem Rechner oder in seinem Netz laufen. Er nennt sie in node.json mit einem Namen; alles andere bleibt zu, denn wer aufruft, gibt nur den Namen an, nie eine Adresse. Die Verbindung ist verschlüsselt, kommt auch durch Router und über ein Relay, und jede braucht das Recht dazu. Das Beispiel nimmt SSH; eine Datenbank oder ein Webserver geht genauso. Es geht nur mit TCP.",
				needs: ["Die Anleitung „Dein erster Knoten“: den Ordner `first-node` mit dem Knoten und das zweite Gerät in `device-b`.", "Den Befehl in einer Version nach `2.0.0-alpha.1`. Der Befehl aus der App `0.1.0` (Releases auf GitHub) ist neu genug, oder du baust ihn aus dem Repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.", "Einen SSH-Server auf dem Rechner des Knotens. Ohne ihn nimmst du ein anderes Programm mit einem TCP-Port."],
				steps: [
					{
						title: "Das Ziel nennen",
						text: "Beende den Knoten, trage `forward` in `node.json` ein und starte ihn neu. Der Name ist frei wählbar, das Ziel ist `<host>:<port>`. Die Notiz von `node check` ist wichtig: Der SSH-Server sieht nur deinen Knoten, nicht das Gerät dahinter. SSH fragt trotzdem nach Schlüssel oder Passwort. Manche Datenbank tut das bei 127.0.0.1 nicht; dann schützt sie nur das Token.",
					},
					{
						title: "Ein Token nur für dieses Ziel",
						text: "`--forward ssh` erlaubt diese eine Weiterleitung und sonst nichts, auch keine andere Methode des Knotens. Mehrere Ziele nennst du mit mehreren `--forward`.",
					},
					{
						title: "Den Knoten merken",
						text: "Mit `node connect` merkt sich das zweite Gerät Adresse, Token und App-Key in seinem Ordner. Die übrigen Befehle dort kommen dann ohne diese Angaben aus.",
					},
					{
						title: "Über einen Port",
						text: "Der Befehl lauscht auf Port 2222, nur auf diesem Rechner, und führt jede Verbindung zum Ziel. Solange er läuft, kann jedes Programm auf diesem Rechner den Port benutzen. Mit einer anderen Adresse, etwa `--listen 0.0.0.0:2222`, können es auch andere Rechner, mit deinem Recht; der Befehl warnt davor.",
					},
					{
						title: "Oder ohne Port, nur für SSH",
						text: "SSH kann seine Verbindung über einen Befehl führen. Dann ist auf deinem Rechner kein Port offen, und `ssh home` genügt; `scp`, `sftp` und `git` gehen genauso. Für `<path>` setzt du den vollen Pfad ein, unter Windows mit `/` statt `\\`.",
					},
				],
				test: [
					{ title: "Ein anderes Ziel geht nicht", text: "Das Token gilt nur für `ssh`. Welche Ziele der Knoten sonst hat, erfährt das Gerät nicht. Die Ablehnung steht im Audit-Log des Knotens." },
					{
						title: "Widerrufen beendet auch, was läuft",
						text: "Lass eine SSH-Sitzung offen und widerrufe das Token. Der Knoten beendet sie in etwa zwei Sekunden. Dasselbe geschieht, wenn das Token abläuft.",
					},
				],
			},
			quic: {
				title: "QUIC neben TCP",
				summary: "Einen Knoten auch über QUIC erreichbar machen und sehen, worüber eine Verbindung läuft.",
				goal: "Einen Knoten, der auf demselben Port über TCP und über QUIC erreichbar ist, und einen Aufruf, der QUIC nimmt und auf TCP ausweicht, wo UDP nicht durchkommt.",
				sides: ["Zweites Gerät", "Knoten"],
				notes: ["zuerst QUIC", "", "", "", "hier antwortet niemand", "nach 250 ms auch TCP", "", ""],
				intro: "QUIC bringt Daten zuverlässig ans Ziel wie TCP, läuft aber über UDP. Jeder Aufruf hat darin einen eigenen Strom: Geht ein Paket verloren, wartet nur der Aufruf, zu dem es gehört. Über TCP warten alle. Du schaltest QUIC mit einer zweiten Adresse in node.json ein; Methoden, Tokens und Verschlüsselung bleiben dieselben. Das können Knoten in Rust und Go, der Befehl `alligator` und die App. Node.js und Browser überspringen die Adresse und nehmen TCP oder WebSocket.",
				needs: [
					"Die Anleitung „Dein erster Knoten“: den Ordner `first-node` mit dem Knoten und das zweite Gerät in `device-b`.",
					"Den Befehl in einer Version nach `2.0.0-alpha.1`. Bis sie erscheint, baust du ihn aus dem Repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`. Dafür braucht Rust einen C-Compiler.",
				],
				panels: "Verlorene Pakete:",
				charts: [
					{ title: "Ein Aufruf nach dem anderen", text: "Millisekunden, weniger ist schneller. Erster Wert: So schnell kam die Hälfte der Antworten. Zweiter: So schnell kamen 99 von 100. Für alle Messungen hier laufen zwei Knoten unter Linux auf demselben Rechner; ein Paket braucht 20 ms hin und zurück, und so viele, wie oben steht, gehen in jeder Richtung verloren.", unit: " ms" },
					{ title: "Antwortzeit bei 200 Aufrufen pro Sekunde", text: "Millisekunden wie oben. Jeder Aufruf startet zu seiner Zeit, auch wenn frühere noch auf Antwort warten.", unit: " ms" },
					{ title: "64 Aufrufe zugleich", text: "Millisekunden wie oben, über eine Verbindung. Ohne Verzögerung, auf demselben Rechner, zählt die Arbeit des Knotens: Rust schafft dort 129 000 Aufrufe pro Sekunde über TCP und 30 000 über QUIC, Go 96 000 und 31 000.", unit: " ms" },
					{ title: "Durchsatz", text: "So viele Daten gehen pro Sekunde durch einen Stream, in Stücken von 60 KiB.", unit: " MB/s" },
					{ title: "Neue Verbindung mit einem Aufruf", text: "Millisekunden; so schnell war die Hälfte. Darin ist der ganze Handshake (Profil `pq`).", unit: " ms" },
				],
				steps: [
					{ title: "Die zweite Adresse eintragen", text: "Beende den Knoten, ergänze `listen` in `node.json` und starte ihn neu. `/udp/4100/quic-v1` heißt: QUIC auf dem UDP-Port 4100. Die Nummer darf dieselbe sein wie bei TCP. Die TCP-Adresse lässt du stehen, für alle, die QUIC nicht können oder in einem Netz sitzen, das UDP sperrt." },
					{ title: "Das Ticket neu erzeugen", text: "Ein Ticket nennt die Adressen, die der Knoten beim Erzeugen hatte. Das neue nennt beide. Wer den Knoten nur mit der Peer-ID sucht, findet beide Adressen in der DHT; die Suche im LAN (mDNS) nennt nur die für TCP." },
					{ title: "Zusehen, wer verbindet", text: "`node peers --live` zeigt jede Verbindung, sobald sie auf- oder zugeht. Am Ende steht, worüber sie läuft: `over=quic`, `over=tcp` oder `over=ws`. Dein eigener Befehl spricht mit dem Knoten auf demselben Rechner und steht als `local` da. Lass ihn laufen." },
					{ title: "Den Knoten aufrufen", text: "Das zweite Gerät hat jetzt zwei Adressen und beginnt mit QUIC. Antwortet darüber 250 ms lang niemand, versucht es dazu TCP; die Verbindung, die zuerst steht, bleibt. Die letzten zwei Zeilen erscheinen in Terminal 2." },
					{ title: "Auf einem Server", text: "Mit `0.0.0.0` nimmt der Knoten Verbindungen aus dem Netz an. Die Firewall muss Port 4100 dann für TCP und für UDP durchlassen, bei Docker gibst du beide frei: `-p 4100:4100 -p 4100:4100/udp`. Meldet `alligator run`, dass Linux dem QUIC-Port wenig Platz gibt, läuft der Knoten trotzdem; die Meldung nennt die Einstellung für mehr. Soll ein Knoten sich nie über QUIC mit anderen verbinden, steht in seiner node.json `\"connect\": { \"quic\": false }`." },
				],
				test: [
					{ title: "Ohne UDP geht es über TCP", text: "Der Aufruf bekommt für QUIC einen Port, auf dem niemand lauscht, so wie bei einer Firewall, die UDP sperrt. Er dauert eine Viertelsekunde länger, und Terminal 2 zeigt `over=tcp`." },
				],
			},
			"network-key": {
				title: "Den Netzschlüssel erneuern",
				summary: "Jemand ist gegangen oder ein Gerät ist weg: dem Netz einen neuen Schlüssel geben, der sich von selbst verteilt.",
				goal: "Ein Netz mit einem neuen Schlüssel, in dem ein ausgeschlossener Service niemanden mehr erreicht, während alle anderen ohne Unterbruch weiterlaufen.",
				sides: ["Du", "greeter", "guests"],
				notes: ["neue Datei neben node.json", "sobald beide verbunden sind", "der neue Schlüssel: guests hat ein gültiges Token", "", "guests ist ausgeschlossen", "keine Antwort mehr"],
				intro: "Alle Knoten eines Netzes haben denselben App-Key. Wer ihn kennt, findet sie und sieht, wann sie laufen. Aufrufen kann er damit nichts, dafür braucht es ein Token. Geht ein Mensch oder ein Gerät, soll auch das Finden enden: Du gibst dem Netz einen neuen Schlüssel. Er gilt nach 7 Tagen und geht bis dahin von Knoten zu Knoten, an alle mit einem gültigen Token. Ausgeschlossene bekommen ihn nicht.",
				needs: [
					"Die Anleitung „Mehrere Services in einem Projekt“: das Projekt `my-stack` mit `greeter` und `guests`; `alligator dev` läuft in Terminal 1.",
					"Den Befehl in einer Version nach `2.0.0-alpha.1`. Bis sie erscheint, baust du ihn aus dem Repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.",
				],
				steps: [
					{
						title: "Sehen, was gilt",
						text: "Der laufende Knoten sagt, seit wann sein Schlüssel gilt, wer ihn erneuern darf und wer ausgeschlossen ist. Den Schlüssel selbst zeigt er nie.",
					},
					{
						title: "Einen neuen Schlüssel machen",
						text: "Der Befehl fragt nach der Passphrase des Netzes, denn die Erneuerung ist mit dem Root unterschrieben. Es ändert sich 7 Tage lang nichts. Ein Gerät, das länger aus war, kommt mit dem alten Schlüssel noch 90 Tage nach dem Wechsel herein und holt sich dabei den neuen.",
					},
					{
						title: "Jemanden ausschließen",
						text: "Statt eines Service geht auch eine Peer-ID. Sobald die Knoten davon wissen, trennen sie die Verbindung und nehmen keine mehr an. Finden kann der Ausgeschlossene sie noch, bis der neue Schlüssel gilt. Wurde etwas gestohlen, nimm dazu `--fast`: Dann gilt er nach einer Stunde. Wer gerade aus ist, findet die anderen danach nur noch über Adressen, die er kennt. Mit `--readmit` lässt du jemanden wieder zu. Ein Ausschluss bleibt, auch wenn du später den ausschließt, der ihn ausgesprochen hat; sieh also nach einem Diebstahl die Liste an und lass wieder zu, wen der Dieb ausgeschlossen hat.",
					},
					{
						title: "Auf Servern",
						text: "Ein Server ist nicht auf deinem Rechner, also kopierst du die Datei hin. Einer genügt, wenn er mit den anderen verbunden ist: Er gibt den Schlüssel weiter, ohne Neustart. In Kubernetes kommt `renewals.key` mit ins Secret. Was eine Instanz danach von anderen erfährt, vergisst sie beim Neustart und fragt wieder danach.",
					},
					{
						title: "Knoten von Personen, ohne Projekt",
						text: "Wo jemand mit Einladungen einlädt, gibt es keinen Root für das Netz. Dort erneuert der Knoten, der einlädt: mit `node key` oder in der App unter „Zugang“, „Netzschlüssel“. Meldest du ein eigenes Gerät als verloren, macht er es von selbst, und der neue Schlüssel gilt nach einer Stunde. Melde es schnell und auf jedem deiner Geräte: Bis dahin kann ein Dieb damit alles, was du kannst, auch deine anderen Geräte ausschließen. Hat er das bei einem deiner Gäste schon getan, braucht der eine neue Einladung und einen neuen Ordner.",
					},
				],
				test: [
					{
						title: "Der Ausgeschlossene kommt nicht mehr herein",
						text: "Sein Token gilt noch, aber schon der Aufbau der Verbindung scheitert. Warum, erfährt er nicht.",
					},
					{
						title: "Wieder zulassen",
						text: "Auch das ist ein neuer Schlüssel. Ein Token braucht `guests` trotzdem; seines gilt noch.",
					},
				],
			},
			browser: {
				title: "Im Browser über WebSocket",
				summary: "Eine statische Webseite verbindet sich mit einem Knoten und ruft seine Methoden auf, auch Streams.",
				goal: "Eine Webseite, die sich über WebSocket mit deinem Knoten verbindet, seine Methoden aufruft und einen Stream abbricht, ohne je einen Root-Schlüssel zu sehen.",
				sides: ["Webserver", "Seite im Browser", "Knoten"],
				notes: ["nur die Seite, keine Schlüssel", "mit Ticket und Token", "", "", "", "", "Cancel bricht ab"],
				intro: "Die TypeScript-Bibliothek läuft auch im Browser. Eine Seite verbindet sich über WebSocket mit einem Ticket und einem Token; einen Root-Schlüssel hat sie nie. Liegt die Seite auf https, muss auch der Knoten verschlüsselt erreichbar sein: über eine Adresse mit `/tls/ws` oder hinter einem Reverse Proxy mit TLS.",
				needs: ["Den Befehl `alligator`.", "Node.js 26 oder neuer, git, Python (oder einen anderen statischen Webserver) und einen Browser."],
				steps: [
					{
						title: "Browser-Bibliothek und Seite bauen",
						text: "Die Bibliothek wird ohne Bundler zu einfachem JavaScript; die Seite ist das Beispiel aus dem Repository.",
					},
					{
						title: "Den Knoten anlegen",
						text: "Ein Service in einem eigenen Ordner, damit der Webserver nie `node.seed` oder den Root ausliefert. Die Methoden kommen aus dem Beispiel des Repositorys. `my-net` ist der App-Key, der in der Seite schon eingetragen ist. Der Befehl warnt, dass man ihn erraten kann; zum Ausprobieren auf deinem Computer genügt er.",
					},
					{
						title: "Root, Adressen und Origin eintragen",
						text: "In `web-node/node/node.json`: `roots` bekommt die ID, die `root init` gerade gezeigt hat. `listen` bekommt zwei Adressen, die mit `/ws` ist für Browser. `ws.origins` erlaubt die Seite; ohne das lehnt der Knoten jeden Browser ab.",
					},
					{ title: "Den Knoten starten", text: "" },
					{ title: "Die Seite ausliefern", text: "In einem zweiten Terminal. Nur auf 127.0.0.1." },
					{ title: "Ein Ticket erzeugen", text: "In einem dritten Terminal, nur mit der WebSocket-Adresse." },
					{
						title: "Ein Token für die Seite",
						text: "Öffne genau `http://localhost:8080/` (`127.0.0.1` wäre ein anderer Origin). Füge das Ticket ein; die Seite zeigt ihre eigene Peer-ID. Stelle dafür ein Token aus, füge es (`alt1…`) ein und drücke Connect. Lade die Seite nicht neu: Ihre Wegwerf-Identität würde sich ändern, und das Token passte nicht mehr.",
					},
				],
				test: [
					{ title: "echo aufrufen", text: "Die Seite listet die Methoden des Knotens. Wähle `echo`, gib `[\"hello\"]` ein und drücke Call." },
					{ title: "Einen Stream lesen und abbrechen", text: "Wähle `count`, gib `[20]` ein, drücke Call, dann Cancel." },
				],
			},
		},
	},
	footer: {
		licenses: "Lizenzen",
		code: "Code: nach Wahl {mit} oder {apache} (MIT OR Apache-2.0).",
		texts: "Spezifikation, Dokumentation und die Texte dieser Website: {cc}, Alligator-Mitwirkende.",
		name: "Der Name „Alligator“ ist nicht lizenziert.",
		contactTitle: "Kontakt:",
		contact: "{repo}; für Fragen und Fehler die {issues}.",
		repo: "alligator-is/alligator auf GitHub",
		issues: "Issues",
	},
	notFound: { title: "Nicht gefunden", text: "Diese Seite gibt es nicht. Zur {home}.", home: "Startseite" },
}
