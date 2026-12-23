import type { Dict } from "./en"

export const it: Dict = {
	nav: { start: "Primi passi", spec: "Specifica", api: "API", examples: "Esempi", app: "App", downloads: "Download", main: "Menu principale", language: "Lingua", repo: "Codice sorgente su GitHub" },
	skip: "Vai al contenuto",
	preview: "Anteprima: questo sito non è ancora pubblicato.",
	code: { copy: "Copia", copied: "Copiato" },
	home: {
		title: "Alligator – RPC peer-to-peer sicuro",
		description:
			"Alligator v2: RPC peer-to-peer sicuro. I nodi offrono metodi, i token Biscuit decidono chi può chiamare cosa; Noise e ML-KEM; nativo in TypeScript, Go e Rust.",
		kicker: "Alligator v2 · bozza {version}",
		h1: "RPC peer-to-peer sicuro",
		lead: "I nodi offrono metodi e i token Biscuit decidono chi può chiamare cosa. Le connessioni sono cifrate con Noise e, di default, anche con ML-KEM, resistente ai computer quantistici. Nativo in TypeScript, Go e Rust, senza FFI, con il comando {cmd} e un’app desktop.",
		start: "Inizia",
		readSpec: "Leggi la specifica",
		pagesLabel: "Pagine",
		pages: {
			spec: "Il protocollo completo, con indice e ricerca .",
			api: "Ogni funzione e ogni tipo di TypeScript, Go e Rust, dal codice.",
			start: "Installare, un primo progetto in TS, Go e Rust, i flussi.",
			app: "Guide passo per passo per l’app desktop.",
			examples: "Primo nodo, metodi in TS, Go e Rust, stream, inviti.",
			downloads: "App e comando: con la prima versione pubblicata.",
		},
		whatTitle: "Cosa fa",
		features: [
			["Chiamate", "Un’unica primitiva per chiamata, notifica e stream source, sink e duplex, con crediti, annullamento e timeout. Gli argomenti vengono verificati con gli schemi di $describe."],
			["Diritti", "I token Biscuit con Datalog decidono chi può chiamare cosa: per metodo o prefisso, tramite gruppi, a tempo, revocabili."],
			["Cifratura", "Noise IK end-to-end. Il profilo predefinito pq aggiunge ML-KEM-768 contro i computer quantistici e sigilli ML-DSA-65 sui token. Poco traffico: un handshake classico richiede 222 byte."],
			["Trovarsi", "Record di indirizzi e ticket firmati, mDNS nella LAN, relay, hole punching, port mapping, IPv6 e WebSocket anche dal browser."],
			["Inviti", "Un link o un codice QR con un codice monouso; le due parti confrontano un numero. I tuoi dispositivi vengono collegati."],
			["Bilanciamento del carico", "Le chiamate vanno al fornitore meno carico che soddisfa le esigenze della chiamata, a scelta all’interno di gruppi e zone."],
			["Protezione dei dati", "Un registro di audit pseudonimo con conservazione breve, esportazione e cancellazione per peer (GDPR, LPD svizzera)."],
		],
		command:
			"Il comando {cmd} avvia nodi con il motore {rust}, {node} o {go}, li gestisce ed emette root, token e ticket. L’app desktop fa lo stesso con un’interfaccia; le sue chiavi restano nella sua parte Rust.",
		getTitle: "Installare",
		getText: "Il protocollo è una bozza (specifica {version}). Nessun pacchetto è ancora pubblicato; questi comandi funzioneranno dalla prima versione.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 24.12 o più recente; funziona anche nel browser tramite WebSocket." },
		go: { label: "Go", note: "Nome del pacchetto: alligator." },
		rust: { label: "Rust (crates.io)", note: "Nel codice: use alligator::*;" },
		cli: { label: "Comando alligator", note: "Avvia e gestisce nodi, emette root, token e ticket." },
	},
	downloads: {
		title: "Download",
		description: "L’app desktop di Alligator, il comando alligator e le librerie: con la prima versione pubblicata.",
		comingTitle: "Con la prima versione pubblicata",
		comingText: "Non è ancora pubblicato nulla. Con la prima versione troverai qui:",
		app: "l’app desktop, con programma di installazione e aggiornamenti firmati;",
		cmd: "il comando alligator.",
		libsTitle: "Librerie e comando",
		libsText: "Questi sono i nomi dei pacchetti per la prima versione:",
	},
	spec: {
		title: "Specifica",
		description:
			"La specifica del protocollo Alligator v2: identità, handshake, chiamate, diritti, gestione, attraversamento NAT, protezione dei dati.",
		kicker: "Specifica · bozza {version}",
		license:
			"«{title}», contributori di Alligator, con licenza {cc}. Mostrata qui senza modifiche, convertita da Markdown in HTML. Gli esempi di codice contenuti possono essere usati anche con licenza MIT OR Apache-2.0; il nome «Alligator» non è concesso in licenza.",
		licenseTranslated:
			"«{title}», tradotta dall’originale tedesco dai contributori di Alligator, con licenza {cc}. Convertita da Markdown in HTML. Gli esempi di codice contenuti possono essere usati anche con licenza MIT OR Apache-2.0; il nome «Alligator» non è concesso in licenza.",
		side: "Ricerca e indice",
		search: "Cerca nella specifica",
		searchHint: "ad es. {word}",
		none: "Nessun risultato.",
		one: "1 sezione trovata.",
		many: "{n} sezioni trovate.",
		more: "{n} sezioni trovate, mostrate le prime {shown}.",
		contents: "Indice",
		contentsLabel: "Indice della specifica",
		anchor: "Link a {title}",
		onlyGerman: "Per ora solo in tedesco",
		onlyGermanText:
			"Non esiste ancora una versione italiana della specifica: il testo qui sotto è l’originale tedesco. La ricerca e l’indice usano le sue parole tedesche; il tuo browser può tradurre il testo per te.",
		original: "originale tedesco",
		translated: "Traduzione",
		translatedText:
			"Questa è una traduzione dell’{original}. In caso di differenze vale il testo tedesco.",
		fallback: "Non ancora in italiano",
		fallbackText:
			"Non esiste ancora una versione italiana della specifica: qui sotto c’è la traduzione inglese dell’{original}. In caso di differenze vale il testo tedesco; il tuo browser può tradurre la pagina per te.",
		behind:
			"L’{original} è cambiato dopo questa traduzione della bozza {from}; le ultime modifiche per ora esistono solo in tedesco.",
	},
	api: {
		title: "Riferimento API",
		description: "Riferimento delle librerie Alligator per TypeScript, Go e Rust, generato dal loro codice.",
		lead: "Ogni funzione, tipo e costante pubblici delle tre librerie, letti dal codice e dai suoi commenti a ogni build di questo sito.",
		translated: "Traduzione",
		translatedText: "Le descrizioni sono tradotte dai commenti in inglese nel codice. In caso di differenze vale la {original}. Nomi, firme e codice restano come sono.",
		original: "versione inglese",
		untranslated: "Testo originale inglese, non ancora tradotto",
		alsoIn: "Anche in",
		library: "API {name}",
		count: "{n} voci in {m} {unit}",
		modules: "moduli",
		files: "file",
		moduleList: "Moduli",
		fileList: "File",
		install: "Installare",
		use: "Nel codice",
		search: "Cerca nell’API {name}",
		searchHint: "ad es. call",
		none: "Nessun risultato.",
		one: "1 voce trovata.",
		many: "{n} voci trovate.",
		more: "{n} voci trovate, mostrate le prime {shown}.",
		source: "Sorgente",
		sourceOf: "Sorgente di {name} su GitHub",
		contents: "Indice",
	},
	app: {
		title: "App desktop",
		get: "L’app arriva con la prima versione: {downloads}.",
	},
	start: {
		title: "Primi passi",
		description: "Primi passi con Alligator: installarlo, creare una rete e un nodo, scrivere metodi in TypeScript, Go o Rust, provarli con il comando alligator o con l’app e avviare un secondo nodo.",
		lead: "Il tuo primo nodo in cinque passi: installa Alligator, crea una rete, avvia un nodo con metodi tuoi in TypeScript, Go o Rust, provalo con il comando {cmd} o con l’app e aggiungine un secondo.",
		notYet: "Non è ancora pubblicato nessun pacchetto: i comandi di installazione funzioneranno con la prima versione. Fino ad allora gli esempi nel repository girano con il suo codice.",
		installTitle: "1. Installare Alligator",
		installText: "Il comando {cmd} crea reti e nodi e chiama metodi. Con la prima versione sarà disponibile in {downloads}; con Rust funziona anche così:",
		installApp: "Se preferisci cliccare, usa l’app desktop, anch’essa in {downloads}. Per il tuo progetto ti servono inoltre Node.js 24.12 o successivo, Go o Rust.",
		netTitle: "2. Creare una rete e un nodo",
		netText: "In una nuova cartella {folder}: {rootInit} crea il root, la chiave principale della tua rete, e chiede una passphrase che lo cifra. {nodeInit} crea un nodo che si fida di questo root e ascolta sulla porta 4100 di questo computer.",
		netFiles: "Poi nella cartella ci sono {root} (il root, segreto), {rootId} (il suo ID pubblico), {seed} (la chiave del nodo: non condividerla mai, non metterla mai sotto controllo di versione), {json} (le impostazioni) e {datalog} (chi può chiamare cosa).",
		projectTitle: "3. Scrivere i metodi e avviare il nodo",
		projectText: "Scegli il tuo linguaggio. La stessa cartella {folder} diventa un progetto; il suo programma avvia il nodo da {json} con due metodi propri: {hello} risponde una volta, {count} è uno stream e invia numeri uno dopo l’altro, poi un risultato.",
		language: "Linguaggio di programmazione",
		setup: "Creare il progetto",
		run: "Avviare",
		started: "Ognuno dei tre programmi si presenta così e resta in esecuzione finché non lo fermi con Ctrl+C:",
		output: "Output",
		tryTitle: "4. Provare",
		tryText: "Lascia il nodo in esecuzione e apri un secondo terminale nella cartella {folder}. Il comando e l’app raggiungono il nodo tramite {json}, attraverso il suo accesso locale su questo computer; non serve alcun token.",
		cliTitle: "Con il comando alligator",
		methodsText: "Quali metodi offre il nodo? I tuoi compaiono tra quelli integrati ({admin}, {node}):",
		callText: "Poi chiama {hello} e {count}. Gli argomenti sono JSON, altrimenti testo: world diventa il testo \"world\", 3 il numero 3.",
		appTitle: "Con l’app",
		appSteps: [
			"Nell’area di lavoro «Nodi» fai clic su «Connetti dispositivo».",
			"In «Oppure un nodo su questo computer (node.json)» scegli il file {json} nella cartella {folder} e fai clic su «Connetti».",
			"Seleziona il nodo nell’elenco. In «Metodi» ci sono {hello} e {count}: fai clic su {hello}, inserisci world e fai clic su «Prova». La risposta compare sotto.",
			"Per {count} inserisci un numero: i numeri arrivano uno dopo l’altro, alla fine il risultato.",
		],
		secondTitle: "5. Un secondo nodo",
		secondText: "Ogni nodo con la stessa chiave dell’app e lo stesso root fa parte della tua rete. Creane un secondo nella sottocartella {second}, sulla porta 4101:",
		secondRun: "Avvia lo stesso programma in un altro terminale, questa volta con il suo {json}:",
		balanceText: "Ora due nodi offrono {hello}. Con {balance} il comando distribuisce la chiamata e chiama il nodo con il costo più basso; {candidates} mostra invece la classifica dei due nodi.",
		secondApp: "Nell’app colleghi il secondo nodo allo stesso modo. Per un metodo offerto da entrambi, «Bilanciamento del carico: candidati» mostra i due nodi e «Chiama in modo distribuito» ne sceglie uno.",
		tokensText: "Perché i nodi possano chiamarsi a vicenda, ricevono dei diritti: come token del tuo root o tramite un invito. Di più in {firstNode} e {invitations}.",
		moreTitle: "Per saperne di più",
		streamsText: "{count} è una source: il fornitore invia item e poi un risultato. Esistono anche call (come {hello}), notify (senza risposta), sink (chi chiama invia item) e duplex (inviano entrambi). Un esempio con tutti e cinque i tipi: {ts}, {go}, {rust}.",
		tutorial: "Tutorial",
		apiRef: "Riferimento API",
	},
	examples: {
		title: "Esempi",
		description: "Tutorial passo per passo per Alligator: primo nodo, metodi in TypeScript, Go e Rust, stream, inviti, bilanciamento del carico, browser.",
		lead: "Tutorial passo per passo: cosa installare, quali file scrivere, come avviare e come verificare che funzioni. Ogni passo è stato eseguito con il codice attuale; sul tuo computer peer ID, ticket e token saranno diversi.",
		all: "Tutti gli esempi",
		need: "Cosa ti serve",
		needs: {
			cli: "Il comando `alligator`. Prima della prima versione lo compili dal repository (serve Rust; ci vogliono alcuni minuti):",
			ts: "Node.js 24.12 o più recente e la libreria TypeScript. Prima della prima versione cloni il repository una volta e compili la libreria (`npm run build`, di nuovo dopo ogni `git pull`); nel tuo progetto `npm install /path/to/alligator/js` la collega (`/path/to/alligator` è la cartella del clone):",
			go: "Go 1.27 o più recente. `go get alligator.is/go` funziona già: prende il modulo dal repository.",
			rust: "Rust 1.89 o più recente. Prima della prima versione `cargo add` prende il crate dal repository.",
		},
		terminals: "I comandi girano in un terminale; l’etichetta di ogni blocco dice in quale (il terminale 1 esegue il nodo, il terminale 2 gli parla). Su Windows usa PowerShell; in Git Bash esegui prima `export MSYS_NO_PATHCONV=1`, altrimenti trasforma indirizzi come `/ip4/…` in percorsi di file. `root init` chiede una passphrase che cifra la chiave del root; gli script possono metterla in `ALLIGATOR_PASSPHRASE`. Il comando parla tedesco sui sistemi tedeschi e inglese ovunque altrove; gli output mostrati qui sono in inglese.",
		steps: "Passo per passo",
		test: "Provalo",
		stop: "Fermare e pulire",
		stopText: "Premi Ctrl+C in ogni terminale che esegue un nodo. Le cartelle contengono segreti: `node.seed`, `*.root`, `admin.seed` e i file dei token, e accanto a ogni node.json le cartelle che il nodo crea (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Non metterli mai nel repository; un `.gitignore` per il progetto:",
		output: "Output",
		terminal: "Terminale {n}",
		readOn: "Per saperne di più",
		inRepo: "Nel repository:",
		items: {
			"first-node": {
				title: "Il tuo primo nodo",
				summary: "Creare un root e un nodo, avviarlo e lasciare che un secondo dispositivo lo chiami.",
				intro: "Un nodo offre metodi ai suoi peer. Il root è la tua chiave principale: i nodi si fidano di lui, e i token che firma decidono chi può chiamare cosa. Qui crei entrambi con il comando alligator, avvii il nodo, lo esamini e fai entrare un secondo dispositivo.",
				needs: ["Il comando `alligator`, nient’altro: questo nodo ha solo i suoi metodi integrati."],
				steps: [
					{
						title: "Creare un root",
						text: "`root init` chiede una passphrase e salva la chiave del root cifrata in `my-net.root`; accanto, `my-net.root.id` contiene l’ID pubblico del root (`bq…`). Conserva la passphrase: ti serve per emettere token.",
					},
					{
						title: "Creare il nodo",
						text: "`node init` scrive `node.seed` (la chiave segreta del nodo), `node.json` (le sue impostazioni) e `access.datalog` (i diritti dei gruppi). L’app key separa la tua rete dalle altre: solo i nodi con la stessa app key possono parlarsi.",
					},
					{
						title: "Guardare node.json e verificarlo",
						text: "`mode: closed` fa entrare solo i peer con un token valido di uno dei `roots`. `listen` contiene gli indirizzi come multiaddr; 127.0.0.1 tiene il nodo su questo computer. `node check` segnala tutti gli errori in una volta.",
					},
					{
						title: "Avviare il nodo",
						text: "Il nodo gira finché non lo fermi. Oltre al suo indirizzo di rete ascolta su una pipe locale (su Linux e macOS un file socket): i comandi sullo stesso computer lo raggiungono lì senza token.",
					},
					{
						title: "Esaminare il nodo in esecuzione",
						text: "Apri un secondo terminale nella cartella sopra `first-node`. Un nodo senza metodi propri offre solo i metodi integrati `admin.` e `node.`; i tutorial sui metodi aggiungono i tuoi.",
					},
					{
						title: "Un secondo dispositivo: il suo peer ID",
						text: "Il secondo dispositivo è un terzo terminale nella stessa cartella superiore; su un vero secondo computer funziona allo stesso modo. `node whoami` crea la sua identità (`admin.seed`) e mostra il suo peer ID.",
					},
					{
						title: "Un token per il secondo dispositivo",
						text: "Di nuovo nel terminale 2: il root firma un token che permette solo a questo peer di chiamare `admin.status` per sette giorni. Senza `--file` il comando cerca `root.root`.",
					},
					{
						title: "Il ticket del nodo",
						text: "Un ticket (`alg1…`) contiene il peer ID e gli indirizzi del nodo, così si può condividere come testo o QR code (`--qr`). Il secondo dispositivo lo legge con `ticket show`.",
					},
				],
				test: [
					{
						title: "Chiamare il nodo dal secondo dispositivo",
						text: "Attraverso la rete, con il peer ID e l’indirizzo del ticket, il token e l’app key:",
					},
					{
						title: "Un metodo senza diritto viene rifiutato",
						text: "Il token permette solo `admin.status`, quindi il nodo risponde `403`. Il suo log di audit registra il rifiuto.",
					},
				],
			},
			"methods-typescript": {
				title: "Metodi in TypeScript",
				summary: "Scrivere metodi e uno stream in TypeScript, farli offrire da un nodo, chiamarli e testarli.",
				intro: "I metodi sono semplici funzioni con un nome, un numero e una descrizione dei loro argomenti. Un nodo avviato con `--module` li carica da un file TypeScript; non serve nessun passo di build.",
				needs: ["Il comando `alligator`.", "Node.js 24.12 o più recente e la libreria TypeScript."],
				steps: [
					{
						title: "Creare un progetto",
						text: "Il nodo carica il tuo modulo con la libreria di questa cartella, quindi gli serve un `package.json` con `type: module`.",
					},
					{ title: "Creare un root e un nodo", text: "Come per il primo nodo: un root e un nodo che si fida di lui." },
					{
						title: "Scrivere i metodi",
						text: "`echo` è una chiamata: una risposta per chiamata. `count` è una source: invia elementi, poi un risultato. Gli ID da 0 a 7 appartengono al protocollo. `describe` dice ai chiamanti argomenti e risultato; il nodo controlla ogni chiamata prima che il tuo handler giri.",
					},
					{ title: "Avviare il nodo con il modulo", text: "Il nodo ora offre due metodi propri." },
					{ title: "Guardare i metodi", text: "In un secondo terminale nella stessa cartella. `--schema` mostra anche argomenti e risultati." },
					{
						title: "Chiamarli",
						text: "Gli argomenti sono JSON dove possibile, altrimenti testo. Una source stampa i suoi elementi uno per riga, poi il risultato. Gli altri peer chiamano allo stesso modo attraverso la rete con un token: vedi il primo nodo.",
					},
				],
				test: [
					{
						title: "Argomenti sbagliati vengono rifiutati",
						text: "`42` è un numero, non un testo, e `count` permette al massimo 100: il nodo risponde `400` prima che l’handler giri.",
					},
					{
						title: "Un test automatico",
						text: "Il test avvia un nodo con i tuoi metodi e un chiamante in un solo processo, con chiavi di test fisse, e li chiama su 127.0.0.1.",
					},
				],
			},
			"methods-go": {
				title: "Metodi in Go",
				summary: "Un nodo in Go con metodi e codici di errore propri, chiamato dal comando e testato con go test.",
				intro: "In Go il tuo programma è il nodo: carica node.json e offre una lista di metodi, ognuno un handler che riceve un contesto e la richiesta.",
				needs: ["Il comando `alligator`.", "Go 1.27 o più recente."],
				steps: [
					{ title: "Creare un progetto", text: "`go get alligator.is/go` aggiunge la libreria (pacchetto `alligator`)." },
					{ title: "Creare un root e un nodo", text: "Come per il primo nodo: un root e un nodo che si fida di lui." },
					{
						title: "Scrivere il programma",
						text: "`add` e `div` prendono due interi senza segno; grazie allo schema in `Describe` il nodo rifiuta tutto il resto prima che l’handler giri. `div` restituisce un errore proprio con codice 1000. `RunNode` avvia il nodo da node.json con i tuoi metodi.",
					},
					{ title: "Avviarlo", text: "Il programma mostra il suo peer ID e i suoi indirizzi e gira fino a Ctrl+C." },
					{ title: "Chiamare i metodi", text: "In un secondo terminale nella stessa cartella, attraverso la pipe o il socket locale." },
					{
						title: "Errori e loro codici",
						text: "Da 1000 in su sono codici tuoi. 400 viene dallo schema, 404 significa che il metodo non esiste.",
					},
				],
				test: [
					{
						title: "Un test automatico",
						text: "Due nodi in un test, con chiavi di test fisse e senza node.json: un fornitore con i tuoi metodi e un chiamante.",
					},
				],
			},
			"methods-rust": {
				title: "Metodi in Rust",
				summary: "Un nodo in Rust su Tokio con metodi e codici di errore propri, chiamato dal comando e testato con cargo test.",
				intro: "In Rust il tuo programma è il nodo: il crate alligator-is (nel codice `alligator`) carica node.json e offre i tuoi metodi con handler asincroni.",
				needs: ["Il comando `alligator`.", "Rust 1.89 o più recente."],
				steps: [
					{
						title: "Creare un progetto",
						text: "Oltre alla libreria: Tokio per il codice asincrono e Ctrl+C, e `serde_json` per scrivere lo schema in JSON.",
					},
					{ title: "Creare un root e un nodo", text: "Come per il primo nodo: un root e un nodo che si fida di lui." },
					{
						title: "Scrivere il programma",
						text: "`add` e `div` prendono due interi senza segno; grazie allo schema in `describe` il nodo rifiuta tutto il resto prima che l’handler giri. `div` restituisce un errore proprio con codice 1000. `run_node` avvia il nodo da node.json con i tuoi metodi.",
					},
					{ title: "Avviarlo", text: "La prima compilazione richiede alcuni minuti. Il programma mostra il suo peer ID e i suoi indirizzi e gira fino a Ctrl+C." },
					{ title: "Chiamare i metodi", text: "In un secondo terminale nella stessa cartella, attraverso la pipe o il socket locale." },
					{
						title: "Errori e loro codici",
						text: "Da 1000 in su sono codici tuoi. 400 viene dallo schema, 404 significa che il metodo non esiste.",
					},
				],
				test: [
					{
						title: "Un test automatico",
						text: "Due nodi in un test, con chiavi di test fisse e senza node.json: un fornitore con i tuoi metodi e un chiamante. `main.rs` dichiara già il modulo `tests`.",
					},
				],
			},
			streams: {
				title: "Stream",
				summary: "Chiamata, notify, source, sink e duplex: un metodo per tipo, chiamato dalla riga di comando, con annullamento, timeout e crediti.",
				intro: "Ogni chiamata ha argomenti e un risultato e, se serve, un flusso di elementi in entrata, in uscita o in entrambe le direzioni. I crediti impediscono a un mittente veloce di sommergere un ricevente lento; una chiamata si può annullare e ha un timeout.",
				needs: ["Il comando `alligator`.", "Node.js 24.12 o più recente e la libreria TypeScript."],
				steps: [
					{
						title: "Eseguire l’esempio del repository",
						text: "Un programma con un fornitore e un chiamante che usa tutti e cinque i tipi. Lo stesso esempio esiste in Go (`go run ./examples/streams` in `go`) e in Rust (`cargo run --example streams`).",
					},
					{ title: "Creare un progetto, un root e un nodo", text: "Come per i metodi in TypeScript." },
					{
						title: "Scrivere un metodo per tipo",
						text: "`kind` dice cosa scorre: una chiamata (predefinita), notify (nessuna risposta), source (il nodo invia elementi), sink (il chiamante invia elementi) o duplex (entrambi). `slow` ha una scadenza: `timeoutS: 2`. Il modulo scrive con `console.log`, che appare nel terminale del nodo.",
					},
					{ title: "Avviare il nodo", text: "" },
					{
						title: "Chiamata e notify",
						text: "Un notify non riceve risposta; la sua riga appare nel terminale 1: `log: hello without reply`.",
					},
					{ title: "Source", text: "Il nodo invia gli elementi; il comando ne stampa uno per riga, poi il risultato." },
					{
						title: "Sink",
						text: "Il comando invia ogni riga del suo input come elemento, qui i numeri da 1 a 100, e stampa il risultato.",
					},
					{ title: "Duplex", text: "Inviano entrambi: ogni testo entra, torna in maiuscolo, e il risultato li conta." },
					{
						title: "Annullare",
						text: "Avvia una source lenta (500 ms tra gli elementi) e premi Ctrl+C nel terminale 2. Il comando invia CANCEL (499), il nodo ferma l’handler; il terminale 1 mostra `count: cancelled by the caller`.",
					},
					{
						title: "Timeout",
						text: "`slow` può durare al massimo 2 secondi. Dopo, il nodo termina la chiamata con `504`.",
					},
					{
						title: "Crediti",
						text: "Ogni direzione di uno stream parte con 16 crediti; il lettore ne concede altri man mano che elabora gli elementi. Questo programma legge un elemento ogni 100 ms e mostra che il mittente veloce aspetta.",
					},
				],
				test: [
					{
						title: "Casi di errore",
						text: "Un argomento sbagliato, un argomento mancante e un metodo sconosciuto:",
					},
				],
			},
			invitations: {
				title: "Inviti",
				summary: "Dare diritti a un altro dispositivo con un invito invece di copiare token, confermarlo con un numero e revocarlo.",
				intro: "Un invito (`ali1…`, anche come QR code o link `alligator://invite/…`) contiene un codice monouso. Il dispositivo che lo riscatta riceve i diritti dei gruppi scelti; con `--confirm` entrambe le parti mostrano un numero da confrontare.",
				needs: ["Il comando `alligator`.", "Node.js 24.12 o più recente e la libreria TypeScript: il gruppo ha bisogno di un metodo da chiamare."],
				steps: [
					{
						title: "Creare il nodo A",
						text: "Il nodo A non ha bisogno di un tuo root: crea il proprio root di invito per i token che dà.",
					},
					{
						title: "Attivare gli inviti",
						text: "Modifica `node-a/node.json`: `invite.groups` elenca i gruppi che un invito può dare. L’invito contiene l’indirizzo di ascolto; `announce` serve solo se altri raggiungono il nodo con un altro indirizzo. Su un nodo in esecuzione: `alligator node config set invite.groups='[\"friends\"]'`, poi riavvialo.",
					},
					{
						title: "Un metodo e il diritto del gruppo",
						text: "I gruppi ricevono i loro diritti in `access.datalog`: i membri di `friends` possono chiamare `echo`.",
					},
					{ title: "Avviare il nodo A", text: "" },
					{
						title: "Creare un invito",
						text: "In un secondo terminale, dentro `node-a`. `--confirm` ti fa controllare ogni riscatto, `--net` mette l’app key nell’invito. Si può riscattare una volta entro 24 ore; il codice esiste solo in questo testo.",
					},
					{ title: "Attendere il riscatto", text: "`invite confirm` mostra ogni riscatto che aspetta la tua risposta." },
					{
						title: "Accettarlo sull’altro dispositivo",
						text: "In un terzo terminale: `node init --invite` crea il nodo B con l’app key dell’invito e lo riscatta. Mostra un numero di confronto.",
					},
					{
						title: "Confrontare i numeri",
						text: "Il terminale 2 mostra lo stesso numero. Se corrisponde, rispondi `y`. Il nodo B ora tiene in `node-b/held/` un token per il gruppo `friends`; i programmi sul nodo B lo usano quando chiamano il nodo A.",
					},
					{
						title: "I tuoi dispositivi",
						text: "`--device` invita un tuo dispositivo: i due nodi si scambiano i root di invito e possono chiamare i gruppi l’uno dell’altro.",
					},
				],
				test: [
					{ title: "Elencare gli inviti", text: "Premi Ctrl+C nel terminale 2 per terminare `invite confirm`. L’elenco mostra chi ha riscattato l’invito." },
					{ title: "Chiamare il nodo A come nodo B", text: "Nel terminale 3: `--as node-b` chiama con l’identità del nodo B e il token in `node-b/held/`. L’ID peer del nodo A è quello dopo `from` più sopra." },
					{ title: "Revocarlo", text: "Il token del nodo B smette subito di funzionare: la stessa chiamata dal terminale 3 ora fallisce." },
				],
			},
			"load-balancing": {
				title: "Bilanciamento del carico",
				summary: "Tre nodi offrono lo stesso metodo; le chiamate vanno a quello con più spazio, a un gruppo o a una zona.",
				intro: "I nodi possono comunicare il loro carico. Una chiamata distribuita sceglie un fornitore in base al carico e a ciò che la chiamata richiede (must, should, important), e si può limitare a gruppi e zone come `zone:ch`.",
				needs: ["Il comando `alligator`.", "Node.js 24.12 o più recente e la libreria TypeScript."],
				steps: [
					{ title: "Creare un progetto e un root", text: "" },
					{ title: "Creare tre nodi", text: "Stesso root, stessa app key, una cartella e una porta ciascuno." },
					{
						title: "Attivare i rapporti di carico",
						text: "Aggiungi `\"load\": true` in `a/node.json`, `b/node.json` e `c/node.json`. Senza, un nodo non comunica nulla.",
					},
					{ title: "Scrivere il metodo", text: "Lo stesso metodo su ogni nodo; risponde con il nome della cartella del suo nodo." },
					{ title: "Avviare i tre nodi", text: "Un terminale ciascuno, tutti nella cartella `lb`." },
					{
						title: "Vedere la classifica",
						text: "In un quarto terminale. `--candidates` mostra in che ordine i nodi verrebbero scelti, e perché: costo, quota libera, chiamate aperte, CPU, RAM, banda, gruppi. Gli ID peer sono accorciati ai primi e agli ultimi sei caratteri; le chiamate aperte contano solo le chiamate dell’applicazione in corso, non questa richiesta.",
					},
					{
						title: "Distribuire le chiamate",
						text: "`cost` (predefinito) sceglie in base al carico, `roundRobin` a turno, `key` manda la stessa chiave allo stesso nodo.",
					},
					{
						title: "Dire cosa serve alla chiamata",
						text: "`must` esclude nodi, `should` li ordina, `important` pesa ciò che conta. Qui nessun nodo ha una GPU, quindi la chiamata viene rifiutata.",
					},
					{
						title: "Limitare la scelta a una zona",
						text: "Una zona è un gruppo che il nodo dimostra con un token del root. Prendi il peer ID di ogni nodo da `node status`, emetti i token e mettili nei nodi; poi `--group` limita la scelta.",
					},
				],
				test: [
					{
						title: "Un nodo cade",
						text: "Premi Ctrl+C nel terminale 1 (nodo a): le chiamate vanno a b e c.",
					},
				],
			},
			browser: {
				title: "Nel browser via WebSocket",
				summary: "Una pagina web statica si connette a un nodo e chiama i suoi metodi, stream compresi.",
				intro: "La libreria TypeScript funziona anche nei browser. Una pagina si connette via WebSocket con un ticket e un token; non tiene nessuna chiave di root. Un nodo dietro https ha bisogno di `/tls/ws` o di un reverse proxy con TLS.",
				needs: ["Il comando `alligator`.", "Node.js 24.12 o più recente, git, Python (o un altro server web statico) e un browser."],
				steps: [
					{
						title: "Costruire la libreria e la pagina",
						text: "La libreria diventa JavaScript semplice senza bundler; la pagina è l’esempio del repository.",
					},
					{
						title: "Creare il nodo",
						text: "In una cartella sua, così il server web non serve mai `node.seed` né il root. `/ws` è l’indirizzo WebSocket.",
					},
					{
						title: "Consentire l’origine della pagina",
						text: "Aggiungi `ws.origins` in `node/node.json`; senza, il nodo rifiuta ogni browser.",
					},
					{ title: "Avviare il nodo", text: "" },
					{ title: "Servire la pagina", text: "In un secondo terminale. Solo su 127.0.0.1." },
					{ title: "Creare un ticket", text: "In un terzo terminale, solo con l’indirizzo WebSocket." },
					{
						title: "Un token per la pagina",
						text: "Apri esattamente `http://localhost:8080/` (`127.0.0.1` sarebbe un’altra origine). Incolla il ticket; la pagina mostra il proprio peer ID. Emetti un token per lui, incollalo (`alt1…`) e premi Connect. Non ricaricare la pagina: la sua identità usa e getta cambierebbe e il token non andrebbe più bene.",
					},
				],
				test: [
					{ title: "Chiamare echo", text: "La pagina elenca i metodi del nodo. Scegli `echo`, inserisci `[\"hello\"]` e premi Call." },
					{ title: "Leggere uno stream e annullarlo", text: "Scegli `count`, inserisci `[20]`, premi Call, poi Cancel." },
				],
			},
		},
	},
	footer: {
		licenses: "Licenze",
		code: "Codice: a scelta {mit} o {apache} (MIT OR Apache-2.0).",
		texts: "Specifica, documentazione e testi di questo sito: {cc}, contributori di Alligator.",
		name: "Il nome «Alligator» non è concesso in licenza.",
		contactTitle: "Contatto:",
		contact: "{repo}; per domande ed errori le {issues}.",
		repo: "alligator-is/alligator su GitHub",
		issues: "issue",
	},
	notFound: { title: "Non trovata", text: "Questa pagina non esiste. Vai alla {home}.", home: "pagina iniziale" },
}
