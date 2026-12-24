import type { Dict } from "./en"

export const de: Dict = {
	nav: { start: "Erste Schritte", spec: "Spezifikation", api: "API", examples: "Anleitungen", app: "App", downloads: "Downloads", main: "Hauptmenü", language: "Sprache", repo: "Quellcode auf GitHub" },
	skip: "Zum Inhalt springen",
	preview: "Vorschau: Diese Website ist noch nicht veröffentlicht.",
	code: { copy: "Kopieren", copied: "Kopiert" },
	home: {
		title: "Alligator – sicheres Peer-to-Peer-RPC",
		description:
			"Alligator v2: sicheres Peer-to-Peer-RPC. Knoten bieten Methoden an, Biscuit-Tokens entscheiden, wer was aufrufen darf; Noise und ML-KEM; nativ in TypeScript, Go und Rust.",
		kicker: "Alligator v2 · Entwurf {version}",
		h1: "Sicheres Peer-to-Peer-RPC",
		lead: "Knoten bieten Methoden an, und Biscuit-Tokens entscheiden, wer was aufrufen darf. Verbindungen sind mit Noise verschlüsselt und standardmäßig zusätzlich mit dem Post-Quanten-Verfahren ML-KEM. Nativ in TypeScript, Go und Rust, ohne FFI, mit dem Befehl {cmd} und einer Desktop-App.",
		start: "Loslegen",
		readSpec: "Spezifikation lesen",
		pagesLabel: "Seiten",
		pages: {
			spec: "Das ganze Protokoll, mit Inhaltsverzeichnis und Suche.",
			api: "Jede Funktion und jeder Typ von TypeScript, Go und Rust, aus dem Code.",
			start: "Installieren, ein erstes Projekt in TS, Go und Rust, Streams.",
			app: "Schritt-für-Schritt-Anleitungen für die Desktop-App.",
			examples: "Erster Knoten, Methoden in TS, Go und Rust, Streams, Einladungen.",
			downloads: "App und Befehl: kommen mit der ersten Veröffentlichung.",
		},
		whatTitle: "Was es kann",
		features: [
			["Aufrufe", "Ein Grundbaustein für Aufruf, Benachrichtigung, Source-, Sink- und Duplex-Streams, mit Credits, Abbruch und Zeitlimits. Argumente werden gegen die Schemas aus $describe geprüft."],
			["Rechte", "Biscuit-Tokens mit Datalog entscheiden, wer was aufrufen darf: je Methode oder Präfix, über Gruppen, befristet, widerrufbar."],
			["Verschlüsselung", "Noise IK von Ende zu Ende. Das Standardprofil pq ergänzt ML-KEM-768 gegen Quantencomputer und ML-DSA-65-Siegel auf Tokens. Wenig Verkehr: ein klassischer Handshake braucht 222 Bytes."],
			["Einander finden", "Signierte Adresseinträge und Tickets, mDNS im LAN, Relays, Hole Punching, Port-Mapping, IPv6 und WebSocket auch aus dem Browser."],
			["Einladungen", "Ein Link oder QR-Code mit Einmalcode; beide Seiten vergleichen eine Zahl. Eigene Geräte werden verknüpft."],
			["Lastverteilung", "Aufrufe gehen an den Anbieter mit der geringsten Last, der zu den Anforderungen des Aufrufs passt, wahlweise innerhalb von Gruppen und Zonen."],
			["Datenschutz", "Ein pseudonymes Audit-Protokoll mit kurzer Aufbewahrung, Export und Löschung je Peer (DSGVO, Schweizer DSG)."],
		],
		command:
			"Der Befehl {cmd} startet Knoten mit der Engine {rust}, {node} oder {go}, verwaltet sie und stellt Roots, Tokens und Tickets aus. Die Desktop-App kann dasselbe mit einer Oberfläche; ihre Schlüssel bleiben in ihrem Rust-Teil.",
		getTitle: "Installieren",
		getText: "Das Protokoll ist ein Entwurf (Spezifikation {version}). Noch ist kein Paket veröffentlicht; diese Befehle funktionieren ab der ersten Veröffentlichung.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 24.12 oder neuer; läuft auch im Browser über WebSocket." },
		go: { label: "Go", note: "Paketname alligator." },
		rust: { label: "Rust (crates.io)", note: "Im Code: use alligator::*;" },
		cli: { label: "Befehl alligator", note: "Startet und verwaltet Knoten, stellt Roots, Tokens und Tickets aus." },
	},
	downloads: {
		title: "Downloads",
		description: "Die Desktop-App von Alligator, der Befehl alligator und die Bibliotheken: kommen mit der ersten Veröffentlichung.",
		comingTitle: "Kommt mit der ersten Veröffentlichung",
		comingText: "Noch ist nichts veröffentlicht. Mit der ersten Veröffentlichung gibt es hier:",
		app: "die Desktop-App, mit Installer und signierten Updates;",
		cmd: "den Befehl alligator.",
		libsTitle: "Bibliotheken und Befehl",
		libsText: "So heißen die Pakete ab der ersten Veröffentlichung:",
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
		description: "Referenz der Alligator-Bibliotheken für TypeScript, Go und Rust, aus ihrem Code erzeugt.",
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
		get: "Die App gibt es mit dem ersten Release: {downloads}.",
	},
	start: {
		title: "Erste Schritte",
		description: "Erste Schritte mit Alligator: installieren, ein Projekt und einen Service in TypeScript, Go oder Rust anlegen, starten, aufrufen, eine eigene Methode dazuschreiben und testen.",
		lead: "In wenigen Minuten zu deinem ersten Service: anlegen, starten, aufrufen und eine eigene Methode dazuschreiben. Die Sprache wählst du: TypeScript, Go oder Rust.",
		words: [
			"Ein **Service** ist ein Programm, das Methoden anbietet, die andere aufrufen können.",
			"Ein **Netz** sind alle Services und Geräte, die miteinander reden können. Zum Entwickeln gibt es das Netz `dev`, das nur auf deinem Rechner läuft.",
			"Der **Root** ist der Hauptschlüssel eines Netzes. Er entscheidet, wer was aufrufen darf.",
		],
		installTitle: "1. Alligator installieren",
		installText: "Du brauchst den Befehl {cmd}. Mit der ersten Veröffentlichung gibt es ihn unter {downloads}; mit Rust geht es auch so:",
		notYet: "Noch ist nichts veröffentlicht. Bis dahin installierst du den Befehl aus dem Repository; dafür brauchst du Rust, und es dauert ein paar Minuten:",
		tools: "Dazu kommt das Werkzeug deiner Sprache: Node.js ab 24.12, Go ab 1.27 oder Rust ab 1.89. Fehlt es, sagt dir der Befehl, wo du es bekommst.",
		projectTitle: "2. Ein Projekt anlegen",
		projectText: "Ein Projekt ist ein Ordner für alle deine Services. Der Befehl legt ihn an und fragt nach einer Passphrase:",
		projectRoot: "Die Passphrase schützt den Root deines Netzes `dev`. Er liegt nicht im Projekt, sondern im Ordner `.alligator` in deinem Benutzerordner; so gerät er nie in Git.",
		serviceTitle: "3. Einen Service anlegen",
		serviceText: "Unser Service heißt `greeter`. Wähle deine Sprache:",
		language: "Programmiersprache",
		tsNotYet: "Bis zur ersten Veröffentlichung holt sich TypeScript die Bibliothek aus dem Repository. Einmal klonen und bauen, dann beim Anlegen `--lib` mit dem Ordner des Klons angeben:",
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
		streams: "Ein Beispiel mit allen fünf Arten von Methoden, auch mit Streams in beide Richtungen: {ts}, {go}, {rust}.",
		apiRef: "API-Referenz",
	},
	examples: {
		title: "Anleitungen",
		description: "Anleitungen Schritt für Schritt: erster Knoten, Methoden in TypeScript, Go und Rust, Streams, Einladungen, mehrere Services, Docker, Kubernetes, Lastverteilung, Browser.",
		lead: "Anleitungen Schritt für Schritt: was du installierst, welche Dateien du schreibst, wie du es startest und wie du prüfst, dass es läuft. Jeder Schritt wurde mit dem aktuellen Code ausgeführt; Peer-IDs, Tickets und Tokens sind auf deinem Rechner andere.",
		all: "Alle Anleitungen",
		need: "Was du brauchst",
		needs: {
			cli: "Den Befehl `alligator`. Vor der ersten Veröffentlichung baust du ihn aus dem Repository (braucht Rust und dauert ein paar Minuten):",
			ts: "Node.js 24.12 oder neuer. Bis zur ersten Veröffentlichung nimmt `alligator new service --lang ts` die Bibliothek aus dem Repository: einmal klonen, bauen (`npm run build`, nach jedem `git pull` wieder) und den Ordner des Klons mit `--lib` angeben, zum Beispiel `--lib /path/to/alligator`:",
			go: "Go 1.27 oder neuer. `go get alligator.is/go` geht schon jetzt: Es holt das Modul aus dem Repository.",
			rust: "Rust 1.89 oder neuer. Vor der ersten Veröffentlichung holt `cargo add` das Crate aus dem Repository.",
		},
		terminals: "Befehle laufen in einem Terminal; die Beschriftung jedes Blocks sagt, in welchem (Terminal 1 führt den Knoten aus, Terminal 2 spricht mit ihm). Unter Windows nimmst du PowerShell; in Git Bash zuerst `export MSYS_NO_PATHCONV=1`, sonst macht es aus Adressen wie `/ip4/…` Dateipfade. `root init` fragt nach einer Passphrase, die den Root-Schlüssel verschlüsselt; Skripte setzen sie in `ALLIGATOR_PASSPHRASE`. Der Befehl antwortet auf deutschen Systemen deutsch, sonst englisch; die Ausgaben hier sind englisch, mit `--lang en` oder `ALLIGATOR_LANG=en` bekommst du dieselben (Rückfragen beantwortest du dann mit `y` statt `j`).",
		steps: "Schritt für Schritt",
		test: "Ausprobieren",
		stop: "Beenden und aufräumen",
		stopText: "Drücke Strg+C in jedem Terminal, in dem ein Knoten läuft. Die Ordner enthalten Geheimnisse: `node.seed`, `*.root`, `admin.seed` und die Token-Dateien, dazu neben jeder node.json die Ordner, die der Knoten anlegt (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Checke sie nie ein; eine `.gitignore` für das Projekt:",
		output: "Ausgabe",
		terminal: "Terminal {n}",
		readOn: "Weiterlesen",
		inRepo: "Im Repository:",
		items: {
			"first-node": {
				title: "Dein erster Knoten",
				summary: "Einen Root und einen Knoten anlegen, ihn starten und ein zweites Gerät darauf zugreifen lassen.",
				intro: "Ein Knoten bietet seinen Peers Methoden an. Der Root ist dein Hauptschlüssel: Knoten vertrauen ihm, und die Tokens, die er signiert, entscheiden, wer was aufrufen darf. Hier legst du beides mit dem Befehl alligator an, startest den Knoten, schaust ihn an und lässt ein zweites Gerät herein.",
				needs: ["Den Befehl `alligator`, sonst nichts: Dieser Knoten hat nur seine eingebauten Methoden."],
				steps: [
					{
						title: "Einen Root anlegen",
						text: "`root init` fragt nach einer Passphrase und legt den Root-Schlüssel verschlüsselt in `my-net.root` ab; daneben steht in `my-net.root.id` die öffentliche Root-ID (`bq…`). Behalte die Passphrase: Du brauchst sie, um Tokens auszustellen.",
					},
					{
						title: "Den Knoten einrichten",
						text: "`node init` schreibt `node.seed` (den geheimen Schlüssel des Knotens), `node.json` (seine Einstellungen) und `access.datalog` (Rechte von Gruppen). Der App-Key trennt dein Netz von anderen: Nur Knoten mit demselben App-Key können miteinander sprechen.",
					},
					{
						title: "node.json ansehen und prüfen",
						text: "`mode: closed` lässt nur Peers mit einem gültigen Token von einem der `roots` herein. `listen` enthält die Adressen als Multiaddr; 127.0.0.1 hält den Knoten auf diesem Rechner. `node check` meldet alle Fehler auf einmal.",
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
						text: "Über das Netz, mit Peer-ID und Adresse aus dem Ticket, dem Token und dem App-Key:",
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
				intro: "Methoden sind einfache Funktionen mit einem Namen, einer Nummer und einer Beschreibung ihrer Argumente. `alligator new service` schreibt ein Programm, das einen Knoten mit deinen Methoden startet; Node.js führt die TypeScript-Dateien direkt aus, ein Build-Schritt ist nicht nötig.",
				needs: ["Den Befehl `alligator`.", "Node.js 24.12 oder neuer und die TypeScript-Bibliothek."],
				steps: [
					{
						title: "Einen Service anlegen",
						text: "Im Ordner `my-node` liegen jetzt das Programm (`main.ts`), seine Methoden (`methods.ts`), ein Test und in `node/` die Einstellungen des Knotens: Port und Rechte.",
					},
					{
						title: "Die Methoden schreiben",
						text: "Ersetze den Inhalt von `methods.ts`. `echo` ist ein Aufruf: eine Antwort je Aufruf. `count` ist eine Source: Sie sendet Items und dann ein Ergebnis. Die IDs 0 bis 7 gehören dem Protokoll. `describe` nennt Aufrufern Argumente und Ergebnis; der Knoten prüft jeden Aufruf daran, bevor dein Handler läuft.",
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
				intro: "In Go ist dein Programm der Knoten: Es lädt node.json und bietet eine Liste von Methoden an, jede ein Handler, der einen Context und die Anfrage bekommt.",
				needs: ["Den Befehl `alligator`.", "Go 1.27 oder neuer."],
				steps: [
					{ title: "Ein Projekt anlegen", text: "`go get alligator.is/go` fügt die Bibliothek hinzu (Paket `alligator`)." },
					{ title: "Einen Root und einen Knoten anlegen", text: "Wie beim ersten Knoten: ein Root und ein Knoten, der ihm vertraut." },
					{
						title: "Das Programm schreiben",
						text: "`add` und `div` nehmen zwei vorzeichenlose Zahlen; mit dem Schema in `Describe` lehnt der Knoten alles andere ab, bevor der Handler läuft. `div` gibt einen eigenen Fehler mit Code 1000 zurück. `RunNode` startet den Knoten aus node.json mit deinen Methoden.",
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
				intro: "In Rust ist dein Programm der Knoten: Das Crate alligator-is (im Code `alligator`) lädt node.json und bietet deine Methoden mit asynchronen Handlern an.",
				needs: ["Den Befehl `alligator`.", "Rust 1.89 oder neuer."],
				steps: [
					{
						title: "Ein Projekt anlegen",
						text: "Neben der Bibliothek: Tokio für asynchronen Code und Strg+C, und `serde_json`, um das Schema als JSON zu schreiben.",
					},
					{ title: "Einen Root und einen Knoten anlegen", text: "Wie beim ersten Knoten: ein Root und ein Knoten, der ihm vertraut." },
					{
						title: "Das Programm schreiben",
						text: "`add` und `div` nehmen zwei vorzeichenlose Zahlen; mit dem Schema in `describe` lehnt der Knoten alles andere ab, bevor der Handler läuft. `div` gibt einen eigenen Fehler mit Code 1000 zurück. `run_node` startet den Knoten aus node.json mit deinen Methoden.",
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
				intro: "Jeder Aufruf hat Argumente und ein Ergebnis und optional einen Strom von Items hinein, hinaus oder in beide Richtungen. Credits verhindern, dass ein schneller Sender einen langsamen Empfänger überflutet; ein Aufruf lässt sich abbrechen und hat ein Zeitlimit.",
				needs: ["Den Befehl `alligator`.", "Node.js 24.12 oder neuer und die TypeScript-Bibliothek."],
				steps: [
					{
						title: "Das Beispiel des Repositorys ausführen",
						text: "Ein Programm mit Anbieter und Aufrufer, das alle fünf Arten nutzt. Dasselbe Beispiel gibt es in Go (`go run ./examples/streams` im Ordner `go`) und Rust (`cargo run --example streams`).",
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
				summary: "Einem anderen Gerät Rechte mit einer Einladung geben statt Tokens zu kopieren, sie mit einer Zahl bestätigen und widerrufen.",
				intro: "Eine Einladung (`ali1…`, auch als QR-Code oder Link `alligator://invite/…`) enthält einen Einmal-Code. Das Gerät, das sie einlöst, bekommt die Rechte der gewählten Gruppen; mit `--confirm` zeigen beide Seiten eine Zahl zum Vergleichen.",
				needs: ["Den Befehl `alligator`.", "Das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, in einer der drei Sprachen."],
				steps: [
					{
						title: "Ansehen, was vorbereitet ist",
						text: "Beides hat `alligator new service` schon geschrieben: Eine Einladung darf die Gruppe `users` vergeben, und Mitglieder von `users` dürfen jede Methode aufrufen, die mit `greeter.` beginnt. Zuerst ist niemand in der Gruppe. Einen Root von dir braucht der Service dafür nicht: Für die Tokens, die er vergibt, legt er einen eigenen an.",
					},
					{ title: "Den Service starten", text: "`alligator run` baut den Service und startet ihn einmal; `alligator dev` geht auch." },
					{
						title: "Eine Einladung erzeugen",
						text: "In einem zweiten Terminal. `node connect` merkt sich den Service, darum brauchen die nächsten Befehle kein `--node`. Mit `--confirm` prüfst du jede Einlösung, `--net` legt den App-Key in die Einladung. Sie lässt sich einmal innerhalb von 24 Stunden einlösen; der Code steht nur in diesem Text.",
					},
					{ title: "Auf die Einlösung warten", text: "`invite confirm` zeigt jede Einlösung, die deine Antwort braucht." },
					{
						title: "Sie auf dem anderen Gerät annehmen",
						text: "In einem dritten Terminal, im Ordner über `my-stack`. Auf einem echten zweiten Computer geht es genauso, sobald der Service statt auf 127.0.0.1 auf einer Adresse lauscht, die dieser erreicht. `node init --invite` legt einen Knoten mit dem App-Key aus der Einladung an und löst sie ein. Es zeigt eine Vergleichszahl. Ohne `--listen` ruft dieser Knoten nur andere auf und ist selbst nicht erreichbar.",
					},
					{
						title: "Die Zahlen vergleichen",
						text: "Terminal 2 zeigt dieselbe Zahl. Stimmt sie, antworte mit `y`. Der Laptop hält jetzt in `laptop/held/` ein Token für die Gruppe `users`; Programme mit diesem Knoten nutzen es, wenn sie den Service aufrufen.",
					},
					{
						title: "Eigene Geräte",
						text: "Drücke Strg+C in Terminal 2, um `invite confirm` zu beenden. `--device` lädt ein eigenes Gerät ein: Beide Knoten tauschen ihre Einladungs-Roots aus und dürfen die Gruppen des anderen aufrufen. Darum bekommt dieser mit `--listen` eine Adresse.",
					},
					{
						title: "Hinter einem Router: ein Relay",
						text: "Erreicht das andere Gerät deinen Service nicht, weil er hinter einem Router steht, hilft ein Relay: ein Knoten auf einem Rechner mit öffentlicher Adresse, über den beide verbinden. `serve` schaltet es ein. Mit `guests` dürfen auch Geräte ohne Recht am Relay kurz verbinden; dann genügt ihnen die Einladung. Jede solche Verbindung endet nach 3 Minuten oder 256 KiB, und das Relay trägt dann auch Verkehr von Unbekannten. Ohne `guests` braucht jedes Gerät dort ein Token, sonst meldet das Annehmen, dass das Relay keine Gäste durchlässt.",
					},
					{
						title: "Den Service anmelden",
						text: "Der Service braucht am Relay ein Recht, darum das Token; `tokens put` legt es in seinen Ordner `held/`. Nach einem Neustart hält er die Verbindung zum Relay. Nach dem Annehmen suchen beide Seiten einen direkten Weg und brauchen das Relay dann nicht mehr. Das gelingt nicht hinter jedem Router: Soll ein Gerät dauerhaft über das Relay arbeiten, gib auch ihm ein Token, mit `--right node.relay.connect`.",
					},
					{
						title: "Über das Relay einladen",
						text: "Neue Einladungen enthalten jetzt die Adresse des Relays. Lass dabei `--net` und `--device` weg: Eine Einladung hat höchstens 300 Zeichen, und mit dem App-Key ist im Profil `pq` kein Platz mehr für diese Adresse. Das andere Gerät bekommt den App-Key darum bei `node init` und nimmt danach an.",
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
				intro: "Die Services eines Projekts dürfen einander nicht einfach aufrufen. Du erlaubst jedes Paar mit einem Befehl. Bricht jemand in einen Service ein, kommt er so nur an die Services, die dieser aufrufen durfte. Hier fragt ein neuer Service `guests` den `greeter` aus „Erste Schritte“.",
				needs: [
					"Den Befehl `alligator` und das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, in einer beliebigen Sprache.",
					"Node.js ab 24.12 für den neuen Service. Der Code für Go und Rust steht in Schritt 6.",
					"Vor der ersten Veröffentlichung braucht TypeScript die Bibliothek aus dem Repository: In Schritt 1 `--lib` und den Ordner des Klons anhängen.",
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
						text: "`namedPeer` macht aus dem Namen die Peer-ID. `nodeCall` verbindet sich bei Bedarf und ruft die Methode auf. Beide brauchen den laufenden Knoten; `main.ts` übergibt ihn mit `setNode`.",
					},
					{
						title: "Beide starten",
						text: "Läuft `alligator dev` noch, dann beende es zuerst mit Strg+C, damit es den neuen Service findet.",
					},
					{
						title: "Dasselbe in Go oder Rust",
						text: "Hast du `guests` mit `--lang go` oder `--lang rust` angelegt, ist das der Code statt Schritt 4.",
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
				intro: "Ein Service braucht zum Laufen zwei Dinge: sein Programm und den Ordner mit seinen Einstellungen. Das Programm kommt in ein Docker-Image, den Ordner bindest du von außen ein. So steckt nie ein Schlüssel im Image, und du kannst dasselbe Image in jedem Netz benutzen.",
				needs: [
					"Den Befehl `alligator` und Docker.",
					"Das Projekt `my-stack` aus „Erste Schritte“ mit dem Service `greeter`, mindestens einmal mit `alligator dev` gestartet. Dabei entsteht die Datei mit den genauen Paketversionen, die das Dockerfile braucht.",
					"Vor der ersten Veröffentlichung geht es nur mit Go und Rust, ohne `--lib` angelegt. TypeScript braucht dafür das Paket auf npm.",
				],
				steps: [
					{
						title: "Ein Netz für den Server anlegen",
						text: "Das Netz `dev` ist nur für deinen Rechner. Für den echten Betrieb legst du ein eigenes an, mit eigenem Root und eigener Passphrase. Dein Service bekommt darin gleich seine Einstellungen; er lauscht dort auf allen Adressen statt nur auf 127.0.0.1.",
					},
					{
						title: "Das Image bauen",
						text: "Das `Dockerfile` hat `alligator new service` schon angelegt. Es baut in einem ersten Container und legt nur das fertige Programm ins Image. Auf deinem Server brauchst du deshalb weder Go noch Rust.",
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
						text: "Kopiere `greeter.token` in den Ordner des Aufrufers. Die Peer-ID steht in der Ausgabe des Containers. `node connect` merkt sich beides, danach genügt der Name der Methode.",
					},
					{
						title: "Mit Docker Compose",
						text: "Statt der langen Befehle beschreibst du alles in einer Datei neben `project.json`. Weitere Services kommen einfach dazu, jeder mit seinem Port und seinem Ordner.",
					},
					{
						title: "Auf den echten Server",
						text: "Dorthin bringst du das Image (zum Beispiel über eine Registry) und den Ordner `networks/prod/greeter`. Öffne den Port 4100 in der Firewall und verbinde dich mit der Adresse des Servers statt mit 127.0.0.1. Der Root bleibt bei dir.",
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
				intro: "Alle Instanzen teilen sich einen Schlüssel. Nach außen sind sie dadurch ein einziger Knoten mit einer Peer-ID und einer Adresse, und Kubernetes darf Instanzen starten und beenden, wie es will. Das passt für Services, die nichts bei sich speichern, zum Beispiel zum Umwandeln oder Rechnen.",
				needs: [
					"Die Anleitung „Ein Service in Docker“: das Netz `prod`, den Schlüssel in `networks/prod/greeter` und das Token des Aufrufers.",
					"Einen Kubernetes-Cluster ab Version 1.30 und `kubectl`. Zum Ausprobieren reicht der Cluster in Docker Desktop.",
				],
				steps: [
					{
						title: "Die Grenzen pro IP erhöhen",
						text: "Ein Knoten begrenzt, wie viel von einer einzelnen IP-Adresse kommt. Hinter Kubernetes sieht er oft alle Aufrufer unter derselben Adresse und würde nach wenigen Aufrufen dichtmachen. Ergänze deshalb `limits`; die Werte sind ein Anfang, passe sie an deine Last an.",
					},
					{
						title: "Das Image bauen",
						text: "Ein echter Cluster holt das Image aus einer Registry: Gib ihm dann einen Namen wie `registry.example.com/greeter:1`, lade es mit `docker push` hoch und trage den Namen in `greeter.yaml` ein.",
					},
					{
						title: "Einstellungen und Schlüssel hinterlegen",
						text: "Das Secret enthält `node.json`, `access.datalog` und `node.seed`. Änderst du später eine Datei, legst du es neu an und startest die Instanzen mit `kubectl rollout restart deployment/greeter` neu.",
					},
					{
						title: "Die Beschreibung schreiben",
						text: "Zwei Instanzen, davor ein Load Balancer. Der kleine Vorlauf-Container kopiert die Einstellungen, weil der Knoten in seinen Ordner schreibt und ein Secret nur lesbar ist. `preStop` wartet acht Sekunden vor dem Beenden, damit kein Aufruf verloren geht.",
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
						title: "Jede Instanz mit eigenem Schlüssel",
						text: "Sollen sich die Instanzen gegenseitig aufrufen oder eigene Daten behalten, dann nimm statt `greeter.yaml` dieses StatefulSet. Jede Instanz macht sich beim ersten Start einen eigenen Schlüssel und behält ihn in ihrem Volume. `dht` schaltet die DHT ein, ein gemeinsames Adressbuch der Instanzen: Damit finden sie einander über die Peer-ID, auch wenn sich ihre IP ändert. Die ersten Kontakte nennt ihnen der Name `greeter-peers`.",
					},
					{
						title: "Die Instanzen starten",
						text: "Nimm `node.seed` nicht in dieses Secret, sonst hätten alle denselben Schlüssel. Prüfe für die Bereitschaft nur den Port, nicht die DHT, und lass `publishNotReadyAddresses: true` und `podManagementPolicy: Parallel` stehen: Sonst warten die Instanzen beim ersten Start aufeinander, im schlimmsten Fall für immer. Mit einem Token für `admin.` zeigt dir `alligator node dht lookup <peer-id>`, welche Adresse die DHT nennt.",
					},
					{
						title: "Gut zu wissen",
						text: "Eine Verbindung bleibt bei ihrer Instanz; verteilt wird erst bei der nächsten. Einladungen und Änderungen über `alligator node …` gelten nur in der Instanz, die sie bekommt: Nimm hier Tokens vom Root und ändere die Dateien. Braucht jede Instanz eigene Daten, dann nimm das StatefulSet von oben; jede hat dann einen eigenen Schlüssel und eine eigene Peer-ID. Das gilt auch, wenn dein Service selbst andere Knoten aufruft: Zwei Aufrufer mit demselben Schlüssel verdrängen sich dort gegenseitig, und Aufrufe scheitern.",
					},
				],
				test: [
					{
						title: "Aufrufen",
						text: "Mit dem Token aus der Docker-Anleitung. Die Peer-ID ist dieselbe wie dort.",
					},
					{
						title: "Von Hand skalieren",
						text: "Alle vier Instanzen antworten unter derselben Adresse. Läuft der Autoscaler, ändert er die Anzahl danach wieder.",
					},
					{
						title: "Aufräumen",
						text: "Damit verschwinden die Instanzen, die Adresse und das Secret. Der Schlüssel in `networks/prod/greeter` bleibt.",
					},
					{
						title: "Das StatefulSet aufräumen",
						text: "Nur nötig, wenn du es gestartet hast. Die Volumes löschst du einzeln, und mit ihnen verschwinden die Schlüssel der Instanzen.",
					},
				],
			},
			"load-balancing": {
				title: "Lastverteilung",
				summary: "Drei Knoten bieten dieselbe Methode an; Aufrufe gehen an den mit dem meisten Platz, an eine Gruppe oder an eine Zone.",
				intro: "Knoten können ihre Last melden. Ein verteilter Aufruf wählt einen Anbieter nach Last und danach, was der Aufruf braucht (must, should, important), und lässt sich auf Gruppen und Zonen wie `zone:ch` beschränken.",
				needs: ["Den Befehl `alligator`.", "Node.js 24.12 oder neuer und die TypeScript-Bibliothek."],
				steps: [
					{
						title: "Einen Service und einen Root anlegen",
						text: "Das Programm, das `alligator new service` schreibt, startet einen Knoten. Hier läuft es dreimal, jedes Mal mit anderen Einstellungen; der vorbereitete Ordner `node` bleibt ungenutzt.",
					},
					{ title: "Drei Knoten anlegen", text: "Derselbe Root, derselbe App-Key, je ein Ordner und ein Port." },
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
						text: "`must` filtert Knoten aus, `should` reiht sie, `important` gewichtet, worauf es ankommt. Hier hat kein Knoten eine GPU, also wird der Aufruf abgelehnt.",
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
			browser: {
				title: "Im Browser über WebSocket",
				summary: "Eine statische Webseite verbindet sich mit einem Knoten und ruft seine Methoden auf, auch Streams.",
				intro: "Die TypeScript-Bibliothek läuft auch im Browser. Eine Seite verbindet sich über WebSocket mit einem Ticket und einem Token; sie hält keinen Root-Schlüssel. Ein Knoten hinter https braucht `/tls/ws` oder einen Reverse Proxy mit TLS.",
				needs: ["Den Befehl `alligator`.", "Node.js 24.12 oder neuer, git, Python (oder einen anderen statischen Webserver) und einen Browser."],
				steps: [
					{
						title: "Browser-Bibliothek und Seite bauen",
						text: "Die Bibliothek wird ohne Bundler zu einfachem JavaScript; die Seite ist das Beispiel aus dem Repository.",
					},
					{
						title: "Den Knoten anlegen",
						text: "Ein Service in einem eigenen Ordner, damit der Webserver nie `node.seed` oder den Root ausliefert. Die Methoden kommen aus dem Beispiel des Repositorys.",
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
