import type { Dict } from "./en"

export const it: Dict = {
	nav: { start: "Primi passi", spec: "Specifica", api: "API", examples: "Tutorial", app: "App", downloads: "Download", main: "Menu principale", language: "Lingua", repo: "Codice sorgente su GitHub" },
	skip: "Vai al contenuto",
	preview: "Anteprima: questo sito non è ancora pubblicato.",
	code: { copy: "Copia", copied: "Copiato" },
	home: {
		title: "Alligator – RPC peer-to-peer cifrato",
		description:
			"Alligator v2: RPC peer-to-peer cifrato. I nodi offrono metodi, i token Biscuit decidono chi può chiamare cosa; Noise e ML-KEM; nativo in Rust, Go e TypeScript.",
		kicker: "Alligator v2 · bozza {version}",
		h1: "RPC peer-to-peer cifrato",
		lead: "I nodi offrono metodi e i token Biscuit decidono chi può chiamare cosa. Le connessioni sono cifrate con Noise e, di default, anche con ML-KEM, resistente ai computer quantistici. Nativo in Rust, Go e TypeScript, senza FFI, con il comando {cmd} e un’app desktop.",
		start: "Inizia",
		readSpec: "Leggi la specifica",
		pagesLabel: "Pagine",
		pages: {
			spec: "Il protocollo completo, con indice e ricerca .",
			api: "Ogni funzione e ogni tipo di Rust, Go e TypeScript, dal codice.",
			start: "Installare, un primo progetto in Rust, Go e TS, i flussi.",
			app: "Guide passo per passo per l’app desktop.",
			examples: "Primo nodo, metodi in Rust, Go e TS, stream, inviti.",
			downloads: "L’app per Windows e Linux, il comando e le librerie per Rust, Go e npm.",
		},
		whatTitle: "Cosa fa",
		features: [
			["Chiamate", "Un’unica primitiva per chiamata, notifica e stream source, sink e duplex, con crediti, annullamento e timeout. Gli argomenti vengono verificati con gli schemi di $describe."],
			["Diritti", "I token Biscuit con Datalog decidono chi può chiamare cosa: per metodo o prefisso, tramite gruppi, a tempo, revocabili."],
			["Cifratura", "Noise IK end-to-end. Il profilo predefinito pq aggiunge ML-KEM-768 contro i computer quantistici e sigilli ML-DSA-65 sui token. Poco traffico: un handshake classico richiede 222 byte."],
			["Trovarsi", "Record di indirizzi e ticket firmati, mDNS nella LAN, relay, hole punching, port mapping, IPv6, QUIC accanto a TCP e WebSocket anche dal browser."],
			["Inviti", "Un link o un codice QR con un codice monouso; non copi nessun file. I tuoi dispositivi vengono collegati."],
			["Bilanciamento del carico", "Le chiamate vanno al fornitore meno carico che soddisfa le esigenze della chiamata, a scelta all’interno di gruppi e zone."],
			["Protezione dei dati", "Un registro di audit pseudonimo con conservazione breve, esportazione e cancellazione per peer (GDPR, LPD svizzera)."],
		],
		command:
			"Il comando {cmd} avvia nodi con il motore {rust}, {go} o {node}, li gestisce ed emette root, token e ticket. L’app desktop fa lo stesso con un’interfaccia; le sue chiavi restano nella sua parte Rust.",
		getTitle: "Installare",
		getText: "Il protocollo è ancora una bozza (specifica {version}) e i pacchetti sono un’alpha: formato e API possono ancora cambiare.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 26 o più recente; funziona anche nel browser tramite WebSocket." },
		go: { label: "Go", note: "Nome del pacchetto: alligator." },
		rust: { label: "Rust (crates.io)", note: "Nel codice: use alligator::*;" },
		cli: { label: "Comando alligator", note: "Avvia e gestisce nodi, emette root, token e ticket." },
	},
	downloads: {
		title: "Download",
		description: "L’app desktop per Windows e Linux, il comando alligator e le librerie per Rust, Go e npm.",
		programsTitle: "Programmi da scaricare",
		programsText: "L’app desktop, versione {version}, è un’alpha: ancora in sviluppo, sono possibili errori. Il comando {cmd} è in ogni programma di installazione e c’è anche come file singolo.",
		system: "Sistema",
		file: "File",
		files: {
			windows: "Windows 10 o 11",
			deb: "Debian 12, Ubuntu 22.04 o successivi",
			rpm: "Fedora",
			cmdWindows: "Solo il comando, Windows",
			cmdLinux: "Solo il comando, Linux",
			cmdLinuxX64: "Solo il comando, qualsiasi Linux (x86_64)",
			cmdLinuxArm64: "Solo il comando, qualsiasi Linux (ARM64)",
		},
		more: "Checksum, licenze e come installare ogni file: {release}.",
		release: "release su GitHub",
		notesTitle: "Buono a sapersi",
		notes: [
			"Windows avvisa prima dell’avvio, perché il programma di installazione non ha una firma a pagamento. Confronta prima il checksum; poi “Ulteriori informazioni” ed “Esegui comunque” lo avviano.",
			"Rinomina il file singolo in `alligator` (Windows: `alligator.exe`) e mettilo in una cartella del tuo `PATH`. Su Linux rendilo prima eseguibile con `chmod +x`.",
			"L’app non cerca ancora nuove versioni.",
			"Per macOS l’app non c’è ancora. Lì il comando si può compilare con Rust, vedi sotto.",
		],
		libsTitle: "Librerie e comando",
		libsText: "Ecco come ottenerli:",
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
		description: "Riferimento delle librerie Alligator per Rust, Go e TypeScript, generato dal loro codice.",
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
		get: "L’app c’è come alpha per Windows e Linux: {downloads}.",
	},
	start: {
		title: "Primi passi",
		description: "Primi passi con Alligator: installarlo, creare un progetto e un servizio in Rust, Go o TypeScript, avviarlo, chiamarlo, aggiungere un metodo tuo e testarlo.",
		lead: "Il tuo primo servizio in pochi minuti: crearlo, avviarlo, chiamarlo e aggiungere un metodo tuo. Il linguaggio lo scegli tu: Rust, Go o TypeScript.",
		words: [
			"Un **servizio** è un programma che offre metodi che altri possono chiamare.",
			"Una **rete** è l’insieme dei servizi e dei dispositivi che possono parlarsi. Per lo sviluppo c’è la rete `dev`, che funziona solo sul tuo computer.",
			"Il **root** è la chiave principale di una rete. Decide chi può chiamare cosa.",
		],
		installTitle: "1. Installare Alligator",
		installText: "Ti serve il comando {cmd}. Lo installi con Rust, che lo compila; ci vogliono alcuni minuti:",
		installBinstall: "È più veloce con {tool}, che scarica il comando già pronto per Windows e Linux e compila solo su altri sistemi:",
		installReady: "Per Windows e Linux c’è anche il comando già pronto, senza Rust: {downloads}.",
		alpha: "Alligator è ancora in sviluppo, sono possibili errori. Questa è un’alpha: formato e API possono ancora cambiare. Usa quindi la stessa versione per tutti i nodi.",
		tools: "Ti serve anche lo strumento del tuo linguaggio: Rust 1.101, Go 1.27 o Node.js 26, o successivi. Se manca, il comando ti dice dove trovarlo.",
		projectTitle: "2. Creare un progetto",
		projectText: "Un progetto è una cartella per tutti i tuoi servizi. Il comando la crea e chiede una passphrase:",
		projectRoot: "La passphrase protegge il root della tua rete `dev`. Non si trova nel progetto, ma nella cartella `.alligator` della tua cartella utente; così non finisce mai in Git.",
		serviceTitle: "3. Creare un servizio",
		serviceText: "Il nostro servizio si chiama `greeter`. Scegli il tuo linguaggio:",
		language: "Linguaggio di programmazione",
		codeText: "Il servizio sa già fare due cose: `greeter.hello` dà una risposta, `greeter.count` invia più numeri uno dopo l’altro (un flusso). Entrambi sono in un solo file:",
		treeText: "Il tuo codice e le impostazioni sono separati. Così lo stesso codice può girare in seguito anche in un’altra rete, per esempio sul tuo server:",
		files: "Cartelle",
		runTitle: "4. Avviare",
		runText: "Questo comando compila e avvia tutti i servizi del progetto. Resta in esecuzione finché non premi Ctrl+C:",
		output: "Output",
		runKey: "Al primo avvio il servizio crea la propria chiave (`node.seed`). Da essa deriva il suo Peer ID, cioè il suo nome nella rete. La chiave è segreta; il `.gitignore` del progetto la tiene fuori da Git. La prima compilazione con Rust richiede alcuni minuti, poi è veloce.",
		callTitle: "5. Chiamare",
		callText: "Apri un secondo terminale nella cartella `my-stack`. `--node` indica quale servizio intendi:",
		connectText: "Non devi scrivere `--node` ogni volta: `node connect` ricorda il servizio per questa cartella, nel file `admin.target.json`. È sempre uno solo; per un altro servizio indica ancora `--node` o connettiti di nuovo.",
		wrongText: "Se un argomento non va bene, il servizio rifiuta la chiamata prima che il tuo codice venga eseguito. Qui `x` non è un numero:",
		appTitle: "Oppure con l’app desktop",
		appNote: "L’app c’è per Windows e Linux: {downloads}. Ecco come si fa con l’app:",
		appSteps: [
			"Nell’area di lavoro «Nodi» fai clic su «Connetti dispositivo».",
			"In «Oppure un nodo su questo computer (node.json)» scegli il file `networks/dev/greeter/node.json` e fai clic su «Connetti».",
			"Seleziona il nodo nell’elenco, fai clic su `greeter.hello` in «Metodi», inserisci un nome e fai clic su «Prova».",
		],
		addTitle: "6. Aggiungere un metodo tuo",
		addText: "Inserisci questa voce alla fine dell’elenco, dopo `greeter.count`:",
		addSaved: "Basta salvare: `alligator dev` ricompila il servizio e lo riavvia. Se non compila, vedi l’errore e la versione precedente resta in esecuzione.",
		idText: "Ogni metodo ha un nome e un numero (`id`). Sulla linea passa solo il numero, che è corto e fa risparmiare dati. Entrambi possono comparire una sola volta in un servizio e i tuoi numeri iniziano da 8; da 0 a 7 appartengono ad Alligator, per esempio per presentare i diritti e per gli inviti. Non dare mai un vecchio numero a un altro metodo. In un altro servizio puoi riutilizzare gli stessi numeri.",
		testTitle: "7. Testare",
		testText: "Il servizio include dei test. Lo avviano con chiavi di prova nello stesso processo e chiamano i suoi metodi, senza rete:",
		nextTitle: "E poi?",
		next: {
			"several-services": "permettere a un servizio di chiamarne un altro.",
			docker: "costruire il servizio come container e usarlo su un server.",
			kubernetes: "più istanze dietro un unico indirizzo.",
			invitations: "permettere a qualcun altro di chiamare il tuo servizio.",
			"load-balancing": "distribuire le chiamate su più nodi.",
		},
		streams: "Un esempio con tutti e cinque i tipi di metodi, anche con flussi in entrambe le direzioni: {rust}, {go}, {ts}.",
		apiRef: "Riferimento API",
	},
	examples: {
		title: "Tutorial",
		description: "Tutorial passo per passo per Alligator: primo nodo, metodi in Rust, Go e TypeScript, stream, inviti, più servizi, Docker, Kubernetes, protezione dei dati, bilanciamento del carico, QUIC, browser.",
		lead: "Tutorial passo per passo: cosa installare, quali file scrivere, come avviare e come verificare che funzioni. Ogni passo è stato eseguito con il codice attuale; sul tuo computer peer ID, ticket e token saranno diversi.",
		all: "Tutti i tutorial",
		need: "Cosa ti serve",
		needs: {
			cli: "Il comando `alligator`. Lo installi con Rust, ci vogliono alcuni minuti:",
			ts: "Node.js 26 o più recente.",
			go: "Go 1.27 o più recente.",
			rust: "Rust 1.101 o più recente.",
		},
		groups: {
			start: { title: "Per iniziare", text: "Senza scrivere codice, solo con il comando `alligator`: qui conosci nodi, root e token. Inizia da qui." },
			languages: { title: "I tuoi metodi", text: "Gli stessi due metodi in tre linguaggi. Scegli quello che conosci; ne basta uno." },
			more: { title: "Andare oltre", text: "Stream, inviti, più servizi, bilanciamento del carico, SSH attraverso un nodo, QUIC e browser. Ogni tutorial dice in alto su cosa si basa." },
			run: { title: "In produzione", text: "Portare un servizio su un server: prima con Docker, poi in più istanze con Kubernetes. E sapere quali dati sugli altri conserva e quante chiamate gestisce." },
		},
		stepCount: "{n} passi",
		goal: "Alla fine hai",
		sketchTitle: "Chi parla con chi",
		sketchText: "Ciò che succede in questo tutorial, dall’alto in basso. Le parole in maiuscolo sono messaggi del protocollo: CALL chiama un metodo, NOTIFY anche, ma senza risposta, ITEM è una parte di uno stream, DONE il risultato, ERROR un errore con il suo codice. Tutto il resto non è un messaggio del protocollo: file, testi e comandi che passi o digiti, una pagina dal server web o la connessione stessa.",
		tipsTitle: "Buono a sapersi",
		tips: [
			"Ogni blocco dice in quale terminale gira: il terminale 1 di solito esegue il nodo, il terminale 2 gli parla. I blocchi «Output» mostrano cosa dovrebbe comparire; non li digiti.",
			"Dove c’è `<peer-id>` o `…`, metti i tuoi valori: sul tuo computer peer ID, ticket e token sono diversi.",
			"Su Windows usa PowerShell. In Git Bash esegui prima `export MSYS_NO_PATHCONV=1`, altrimenti trasforma indirizzi come `/ip4/…` in percorsi di file.",
			"`root init` chiede una passphrase che cifra la chiave del root; gli script possono metterla in `ALLIGATOR_PASSPHRASE`.",
			"Il comando parla tedesco sui sistemi tedeschi e inglese ovunque altrove; gli output mostrati qui sono in inglese.",
		],
		termsLabel: "Termini: {terms}",
		terms: {
			node: { name: "Nodo", text: "Un programma che offre metodi e accetta chiamate: sul tuo computer, su un server o su un altro dispositivo. Ogni nodo ha la sua chiave segreta (`node.seed`)." },
			method: { name: "Metodo", text: "Una funzione che un nodo offre in rete, con un nome come `admin.status` o `greeter.hello`. Chi può chiamarla lo decidono i token." },
			root: { name: "Root", text: "La tua chiave principale, cifrata con una passphrase. Firma i token, e i nodi che si fidano di lei li accettano. Resta da te e non deve mai finire su un server." },
			token: { name: "Token", text: "Un permesso firmato dal root: quale peer ID può chiamare quali metodi e per quanto tempo. Lo tiene come file chi chiama, oppure come testo `alt1…`." },
			appKey: { name: "App key", text: "Separa la tua rete dalle altre: solo i nodi con la stessa app key si parlano; un token da solo non basta. È casuale e si trova in `app.key`." },
			peerId: { name: "Peer ID", text: "L’identificativo di un nodo o di un dispositivo, calcolato dalla sua chiave segreta. I diritti appartengono sempre a un peer ID; una nuova chiave è un nuovo peer ID." },
			ticket: { name: "Ticket", text: "Un testo `alg1…` o un codice QR con il peer ID e gli indirizzi di un nodo: chi è e dove raggiungerlo. Non contiene diritti." },
			multiaddr: { name: "Multiaddr", text: "Un indirizzo scritto come percorso: `/ip4/127.0.0.1/tcp/4100` è l’indirizzo IP 127.0.0.1 con la porta TCP 4100. Un `/ws` alla fine significa WebSocket, e `/udp/4100/quic-v1` significa QUIC sulla porta UDP 4100." },
			group: { name: "Gruppo", text: "Un nome per più diritti, per esempio `users`. Un token nomina solo il gruppo; cosa permette è scritto presso il nodo, in `access.datalog`." },
			invitation: { name: "Invito", text: "Un testo `ali1…`, un codice QR o un link con un codice monouso. Chi lo riscatta riceve un token per i gruppi dell’invito, senza che tu copi file." },
			relay: { name: "Relay", text: "Un nodo con un indirizzo pubblico attraverso cui si collegano due dispositivi che non si raggiungono direttamente, per esempio dietro router. Il relay non può leggere nulla: la connessione resta cifrata end-to-end." },
			service: { name: "Servizio", text: "Il tuo programma, creato con `alligator new service`: avvia un nodo con i tuoi metodi. Le sue impostazioni stanno in una cartella propria." },
			network: { name: "Rete", text: "I nodi che si fidano dello stesso root e condividono la stessa app key. `alligator new` crea la rete `dev` per il tuo computer; per i server ne crei una tua, per esempio `prod`." },
			stream: { name: "Stream", text: "Una chiamata in cui tra richiesta e risultato scorrono elementi: dal nodo a te (source), da te al nodo (sink) o in entrambe le direzioni (duplex)." },
			schema: { name: "Schema", text: "La descrizione degli argomenti e del risultato di un metodo. Il nodo controlla ogni chiamata in base a esso e rifiuta quelle sbagliate con 400 prima che parta il tuo codice." },
			errorCode: { name: "Codice di errore", text: "Un numero come in HTTP: 400 argomenti sbagliati, 403 non permesso, 404 metodo sconosciuto, 499 annullato, 504 nessuna risposta in tempo. Da 1000 in su sono i tuoi." },
		},
		prev: "Tutorial precedente",
		next: "Tutorial successivo",
		pagerLabel: "Altri tutorial",
		charts: "Misure",
		system: "Sistema operativo",
		steps: "Passo per passo",
		test: "Provalo",
		stop: "Fermare e pulire",
		stopText: "Premi Ctrl+C in ogni terminale che esegue un nodo. Le cartelle contengono segreti: `node.seed`, `app.key`, `*.root`, `admin.seed` e i file dei token, e accanto a ogni node.json le cartelle che il nodo crea (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Non metterli mai nel repository; un `.gitignore` per il progetto:",
		output: "Output",
		terminal: "Terminale {n}",
		readOn: "Per saperne di più",
		inRepo: "Nel repository:",
		items: {
			"first-node": {
				title: "Il tuo primo nodo",
				summary: "Creare un root e un nodo, avviarlo e lasciare che un secondo dispositivo lo chiami.",
				goal: "Un nodo in funzione che fa entrare solo peer con un token del tuo root, e un secondo dispositivo che può chiamare esattamente un metodo.",
				sides: ["Root", "Nodo", "Secondo dispositivo"],
				notes: [
					"in node.json: il nodo si fida di lui",
					"può chiamare admin.status per 7 giorni",
					"con token e app key",
					"permesso",
					"",
					"non nel token: rifiutato",
				],
				intro: "Un nodo offre metodi ai suoi peer. Il root è la tua chiave principale: i nodi si fidano di lui, e i token che firma decidono chi può chiamare cosa. Qui crei entrambi con il comando alligator, avvii il nodo, lo esamini e fai entrare un secondo dispositivo.",
				needs: ["Il comando `alligator`, nient’altro: questo nodo ha solo i suoi metodi integrati."],
				steps: [
					{
						title: "Creare un root",
						text: "`root init` chiede una passphrase e salva la chiave del root cifrata in `my-net.root`; accanto, `my-net.root.id` contiene l’ID pubblico del root (`bq…`). Conserva la passphrase: ti serve per emettere token.",
					},
					{
						title: "Creare il nodo",
						text: "`node init` scrive `node.seed` (la chiave segreta del nodo), `node.json` (le sue impostazioni), `access.datalog` (i diritti dei gruppi) e `app.key`. Questo file contiene un’app key casuale. Separa la tua rete dalle altre: solo i nodi con la stessa app key possono parlarsi. Tienila segreta e dalla agli altri nodi della tua rete con `--app-key-file`.",
					},
					{
						title: "Guardare node.json e verificarlo",
						text: "`mode: closed` fa entrare solo i peer con un token valido di uno dei `roots`. `listen` dice dove ascolta il nodo; 127.0.0.1 significa: solo per questo computer. `node check` segnala tutti gli errori in una volta.",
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
						text: "Attraverso la rete, con il peer ID e l’indirizzo del ticket, il token e l’app key. Su un vero secondo computer copi lì `app.key`.",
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
				goal: "Un servizio in TypeScript con un metodo e uno stream, che chiami dalla riga di comando e verifichi con un test automatico.",
				sides: ["Comando alligator", "Il tuo servizio"],
				notes: [
					"",
					"una chiamata, una risposta",
					"",
					"una source: elementi …",
					"… poi il risultato",
					"",
					"non corrisponde allo schema: il tuo codice non parte nemmeno",
				],
				intro: "I metodi sono semplici funzioni con un nome, un numero e una descrizione dei loro argomenti. `alligator new service` scrive un programma che avvia un nodo con i tuoi metodi; Node.js esegue i file TypeScript così come sono, non serve nessun passo di build.",
				needs: ["Il comando `alligator`.", "Node.js 26 o più recente e la libreria TypeScript."],
				steps: [
					{
						title: "Creare un servizio",
						text: "La cartella `my-node` contiene ora il programma (`main.ts`), i suoi metodi (`methods.ts`), un test e, in `node/`, le impostazioni del nodo: porta e diritti.",
					},
					{
						title: "Scrivere i metodi",
						text: "Sostituisci il contenuto di `methods.ts`. `echo` è una chiamata: una risposta per chiamata. `count` è una source: invia elementi, poi un risultato. Gli ID da 0 a 7 appartengono al protocollo. `describe` dice ai chiamanti argomenti e risultato; il nodo controlla ogni chiamata prima che il tuo handler giri. `desc` è un testo, oppure uno per lingua: chi guarda i metodi riceve quello nella propria lingua, altrimenti quello inglese.",
					},
					{
						title: "Avviare il servizio",
						text: "`alligator dev` scarica i pacchetti, avvia il servizio e lo riavvia dopo ogni modifica. Il nodo ora offre due metodi propri.",
					},
					{
						title: "Guardare i metodi",
						text: "In un secondo terminale nella stessa cartella. `node connect` ricorda il nodo per questa cartella. `--schema` mostra anche argomenti e risultati.",
					},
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
						text: "Sostituisci anche il contenuto di `methods.test.ts`. Il test avvia un nodo con i tuoi metodi e un chiamante in un solo processo, con chiavi di test fisse, e li chiama su 127.0.0.1.",
					},
				],
			},
			"methods-go": {
				title: "Metodi in Go",
				summary: "Un nodo in Go con metodi e codici di errore propri, chiamato dal comando e testato con go test.",
				goal: "Un programma Go che, come nodo, offre due metodi con un proprio codice di errore, chiamati dalla riga di comando e testati con `go test`.",
				sides: ["Comando alligator", "Il tuo programma Go"],
				notes: ["", "", "", "il tuo codice di errore", "", "dallo schema, prima che parta il tuo handler"],
				intro: "In Go il tuo programma è il nodo: carica node.json e offre una lista di metodi, ognuno un handler che riceve un contesto e la richiesta.",
				needs: ["Il comando `alligator`.", "Go 1.27 o più recente."],
				steps: [
					{ title: "Creare un progetto", text: "`go get alligator.is/go` aggiunge la libreria (pacchetto `alligator`)." },
					{ title: "Creare un root e un nodo", text: "Come per il primo nodo: un root e un nodo che si fida di lui." },
					{
						title: "Scrivere il programma",
						text: "`add` e `div` prendono due interi senza segno; grazie allo schema in `Describe` il nodo rifiuta tutto il resto prima che l’handler giri. `div` restituisce un errore proprio con codice 1000. `RunNode` avvia il nodo da node.json con i tuoi metodi. `desc` è un testo, oppure uno per lingua: chi guarda i metodi riceve quello nella propria lingua, altrimenti quello inglese.",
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
				goal: "Un programma Rust che, come nodo, offre due metodi con un proprio codice di errore, chiamati dalla riga di comando e testati con `cargo test`.",
				sides: ["Comando alligator", "Il tuo programma Rust"],
				notes: ["", "", "", "il tuo codice di errore", "", "dallo schema, prima che parta il tuo handler"],
				intro: "In Rust il tuo programma è il nodo: il crate alligator-is (nel codice `alligator`) carica node.json e offre i tuoi metodi con handler asincroni.",
				needs: ["Il comando `alligator`.", "Rust 1.101 o più recente."],
				steps: [
					{
						title: "Creare un progetto",
						text: "Oltre alla libreria: Tokio per il codice asincrono e Ctrl+C, e `serde_json` per scrivere lo schema in JSON.",
					},
					{ title: "Creare un root e un nodo", text: "Come per il primo nodo: un root e un nodo che si fida di lui." },
					{
						title: "Scrivere il programma",
						text: "`add` e `div` prendono due interi senza segno; grazie allo schema in `describe` il nodo rifiuta tutto il resto prima che l’handler giri. `div` restituisce un errore proprio con codice 1000. `run_node` avvia il nodo da node.json con i tuoi metodi. `desc` è un testo, oppure uno per lingua: chi guarda i metodi riceve quello nella propria lingua, altrimenti quello inglese.",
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
				goal: "Un metodo per ogni tipo (chiamata, notify, source, sink, duplex), e un’idea di come agiscono annullamento, timeout e crediti.",
				sides: ["Comando alligator", "Il tuo servizio"],
				notes: [
					"notify: nessuna risposta",
					"",
					"source: il nodo invia …",
					"… poi il risultato",
					"",
					"sink: invii tu …",
					"… il nodo risponde alla fine",
					"",
					"duplex: inviano entrambi",
					"",
					"Ctrl+C annulla la chiamata",
				],
				intro: "Ogni chiamata ha argomenti e un risultato. Uno stream invia elementi nel mezzo: dal nodo a te, da te al nodo o in entrambe le direzioni. I crediti impediscono a un mittente veloce di sommergere un ricevente lento; ogni chiamata si può annullare e ha un timeout.",
				needs: ["Il comando `alligator`.", "Node.js 26 o più recente e la libreria TypeScript."],
				steps: [
					{
						title: "Eseguire l’esempio del repository",
						text: "Un programma con un fornitore e un chiamante che usa tutti e cinque i tipi. Lo stesso esempio esiste in Rust (`cargo run --example streams`) e in Go (`go run ./examples/streams` in `go`).",
					},
					{ title: "Creare un servizio", text: "Come per i metodi in TypeScript." },
					{
						title: "Scrivere un metodo per tipo",
						text: "Sostituisci il contenuto di `methods.ts`; il test in `methods.test.ts` riguarda i vecchi metodi, eliminalo. `kind` dice cosa scorre: una chiamata (predefinita), notify (nessuna risposta), source (il nodo invia elementi), sink (il chiamante invia elementi) o duplex (entrambi). `slow` ha una scadenza: `timeoutS: 2`. Ciò che un metodo scrive con `console.log` appare nel terminale del servizio.",
					},
					{ title: "Avviare il servizio", text: "`alligator run` lo avvia una volta, senza badare alle modifiche." },
					{
						title: "Chiamata e notify",
						text: "In un secondo terminale. Un notify non riceve risposta; la sua riga appare nel terminale 1: `log: hello without reply`.",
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
				summary: "Dare diritti a un altro dispositivo con un invito invece di copiare token, passarlo nel modo giusto e revocarlo.",
				goal: "Un portatile che può chiamare il tuo servizio senza che tu abbia copiato un file, un invito che funziona anche dietro router tramite un relay, e la sua revoca.",
				sides: ["Tu (terminale 2)", "Servizio greeter", "Portatile (terminale 3)"],
				notes: [
					"invito con un codice monouso",
					"come testo, codice QR o link",
					"riscatta l’invito",
					"token per il gruppo users",
					"permesso tramite il gruppo users",
					"",
				],
				intro: "Un invito (`ali1…`, anche come QR code o link `alligator://invite/…`) contiene un codice monouso. Il dispositivo che lo riscatta riceve i diritti dei gruppi scelti.",
				needs: ["Il comando `alligator`.", "Il progetto `my-stack` di «Primi passi» con il servizio `greeter`, in uno dei tre linguaggi."],
				steps: [
					{
						title: "Vedere cosa è già pronto",
						text: "`alligator new service` ha già scritto entrambi: un invito può dare il gruppo `users`, e i membri di `users` possono chiamare ogni metodo che inizia con `greeter.`. All’inizio nel gruppo non c’è nessuno. Il servizio non ha bisogno di un tuo root: crea il proprio per i token che dà.",
					},
					{ title: "Avviare il servizio", text: "`alligator run` compila il servizio e lo avvia una volta; va bene anche `alligator dev`." },
					{
						title: "Creare un invito",
						text: "In un secondo terminale. `node connect` ricorda il servizio, così i comandi seguenti non hanno bisogno di `--node`. `--net` mette l’app key nell’invito. Si può riscattare una volta entro 24 ore; il codice esiste solo in questo testo. Passalo come codice QR dallo schermo (`--qr`) o con un’app di messaggistica con crittografia end-to-end, a un server via SSH, non per e-mail o SMS: chi lo legge lungo il percorso può riscattarlo, e chi lo scambia passa inosservato. Se vuoi ammettere tu ogni riscatto, aggiungi `--confirm` e rispondi in `alligator invite confirm`.",
					},
					{
						title: "Accettarlo sull’altro dispositivo",
						text: "In un terzo terminale, nella cartella sopra `my-stack`. Su un vero secondo computer funziona allo stesso modo, appena il servizio ascolta su un indirizzo raggiungibile da lì invece che su 127.0.0.1. `node init --invite` crea un nodo con l’app key dell’invito e lo riscatta. Il portatile tiene poi in `laptop/held/` un token per il gruppo `users`; i programmi con questo nodo lo usano quando chiamano il servizio. Senza `--listen` questo nodo chiama solo gli altri e non è raggiungibile.",
					},
					{
						title: "I tuoi dispositivi",
						text: "`--device` invita un tuo dispositivo: i due nodi si scambiano i root di invito e possono chiamare i gruppi l’uno dell’altro. Perciò questo riceve un indirizzo con `--listen`. Quando accetti, con `--device` confermi che l’invito viene da un tuo dispositivo. Passa un invito simile con particolare attenzione: il dispositivo può fare tutto ciò che possono fare gli altri tuoi dispositivi.",
					},
					{
						title: "Dietro un router: un relay",
						text: "Se l’altro dispositivo non raggiunge il tuo servizio perché si trova dietro un router, aiuta un relay: un nodo su un computer con indirizzo pubblico attraverso il quale entrambi si connettono. `serve` lo attiva. Il relay fa parte della stessa rete, quindi riceve il file `app.key`. Con `guests` anche i dispositivi senza un diritto presso il relay possono connettersi per breve tempo; allora basta loro l’invito. Ogni connessione di questo tipo termina dopo 3 minuti o 256 KiB, e il relay trasporta allora anche traffico di sconosciuti. Senza `guests` ogni dispositivo ha bisogno di un token presso il relay, altrimenti l’accettazione segnala che il relay non lascia passare ospiti.",
					},
					{
						title: "Registrare il servizio",
						text: "Il servizio ha bisogno di un diritto presso il relay, da qui il token; `tokens put` lo mette nella sua cartella `held/`. Dopo un riavvio mantiene una connessione al relay. Dopo l’accettazione entrambe le parti cercano una via diretta e allora non hanno più bisogno del relay. Non riesce dietro ogni router: se un dispositivo deve lavorare stabilmente tramite il relay, dai un token anche a lui, con `--right node.relay.connect`.",
					},
					{
						title: "Invitare tramite il relay",
						text: "I nuovi inviti contengono ora l’indirizzo del relay. Qui ometti `--net` e `--device`: un invito ha al massimo 300 caratteri, e con l’app key nel profilo `pq` non resta spazio per questo indirizzo. Per questo l’altro dispositivo riceve l’app key con `node init` e accetta dopo. Gli serve il file `app.key`; invialo solo per una via sicura.",
					},
				],
				test: [
					{ title: "Elencare gli inviti", text: "L’elenco mostra chi ha riscattato quale invito." },
					{
						title: "Chiamare il servizio dal portatile",
						text: "Nel terminale 3: `--as laptop` chiama con l’identità del portatile e il token in `laptop/held/`. L’ID peer del servizio è quello dopo `from` più sopra.",
					},
					{ title: "Revocarlo", text: "Il token del portatile smette subito di funzionare: la stessa chiamata dal terminale 3 ora fallisce." },
				],
			},
			"several-services": {
				title: "Più servizi in un progetto",
				summary: "Permettere a un servizio di chiamarne un altro: autorizzarlo con un comando, chiamarlo per nome, togliere il permesso.",
				goal: "Due servizi di cui esattamente uno può chiamare l’altro, per nome e con un token che puoi rinnovare e ritirare.",
				sides: ["Tu", "guests", "greeter"],
				notes: ["token: guests può chiamare greeter.*", "", "per nome, con il token", "", "", "", "non nell’altra direzione"],
				intro: "I servizi di un progetto non possono chiamarsi a vicenda senza permesso. Autorizzi ogni coppia con un comando. Se qualcuno si introduce in un servizio, raggiunge così solo i servizi che questo poteva chiamare. Qui un nuovo servizio `guests` interroga il `greeter` di «Primi passi».",
				needs: [
					"Il comando `alligator` e il progetto `my-stack` di «Primi passi» con il servizio `greeter`, in qualsiasi linguaggio.",
					"Rust 1.101 o più recente per il nuovo servizio. Il codice per Go e TypeScript è nel passo 6.",
				],
				steps: [
					{
						title: "Creare il secondo servizio",
						text: "`guests` riceve una propria cartella, una propria porta e proprie impostazioni.",
					},
					{
						title: "Permettere la chiamata",
						text: "Prima il servizio che chiama, poi quello chiamato. Il comando chiede la passphrase della rete `dev`. `guests` riceve un token per tutti i metodi che iniziano con `greeter.`, e per nient’altro.",
					},
					{
						title: "Che cosa è cambiato",
						text: "`greeter` si trova ora sotto `peers` nelle impostazioni di `guests`, con Peer ID e indirizzo in un unico testo. Nel tuo codice basta quindi il nome. Il token è nella cartella `held`; non finisce mai in Git.",
					},
					{
						title: "Chiamare l’altro servizio",
						text: "`named_peer` ricava dal nome il Peer ID. `node_call` si connette se serve e chiama il metodo. Entrambi hanno bisogno del nodo in esecuzione; `main.rs` lo mette in `NODE`.",
					},
					{
						title: "Avviare entrambi",
						text: "Se `alligator dev` è ancora in esecuzione, fermalo prima con Ctrl+C, così trova il nuovo servizio.",
					},
					{
						title: "Lo stesso in Go o TypeScript",
						text: "Se hai creato `guests` con `--lang go` o `--lang ts`, questo è il codice al posto del passo 4.",
					},
					{
						title: "Rinnovare il token",
						text: "Un token vale al massimo 90 giorni. Lo stesso comando lo sostituisce con uno nuovo. Poi riavvia `guests`: un servizio legge i suoi token all’avvio. Senza un token valido una chiamata finisce dopo circa dieci secondi con il codice 502.",
					},
					{
						title: "Vedere chi può chiamare chi",
						text: "Per ogni rete l’elenco mostra ogni permesso e quanto dura ancora; da 14 giorni prima della fine conta i giorni. Sotto ci sono i diritti dei gruppi. Nel gruppo `users` si entra con un invito. Per questo nessun servizio deve essere in esecuzione.",
					},
					{
						title: "Sui server",
						text: "In una rete per server ogni servizio crea lì la sua chiave, quindi il tuo computer non la conosce. Avvia entrambi i servizi sui loro server; ognuno mostra il suo Peer ID. Inseriscilo una volta, per `greeter` con l’indirizzo del suo server. Dopo `allow` copia `node.json` e la cartella `held` da `networks/prod/guests` sul server di `guests` e riavvialo. Abbiamo provato questo passo con entrambi i servizi su un solo computer, non con due server.",
					},
				],
				test: [
					{
						title: "Chiamare",
						text: "In un secondo terminale nella cartella `my-stack`: `guests` interroga `greeter` e aggiunge parole sue.",
					},
					{
						title: "Tutto il resto rimane vietato",
						text: "`--as` chiama con la chiave e i token di un servizio. `guests` può chiamare i metodi di `greeter`, ma non la sua amministrazione. Il Peer ID è quello di `greeter`, mostrato da `alligator dev`.",
					},
					{
						title: "Non nell’altra direzione",
						text: "`greeter` non ha ricevuto il diritto di chiamare `guests`. Qui il Peer ID è quello di `guests`.",
					},
					{
						title: "Togliere il permesso",
						text: "`deny` revoca ogni token che questo permesso ha avuto, anche quelli rinnovati e le loro copie, e toglie il nome dalle impostazioni di `guests`. Il metodo `guests.welcome` ora fallisce: prima con 403 e, appena `alligator dev` ha riavviato `guests`, con 500, perché non conosce più il nome. Non è un divieto definitivo: restano i diritti da altri token e da inviti. Con `alligator allow guests greeter` lo permetti di nuovo. Per i servizi su server `deny` dice quali file vanno copiati e dove; fino ad allora i vecchi token lì valgono ancora.",
					},
				],
			},
			docker: {
				title: "Un servizio in Docker",
				summary: "Costruire un servizio come container, avviarlo e permettere a un altro computer di chiamarlo.",
				goal: "Un servizio come container Docker la cui chiave resta fuori dall’immagine, e un altro computer che può chiamare esattamente i suoi metodi.",
				sides: ["Root prod", "Chiamante", "Container greeter"],
				notes: ["può chiamare greeter.*, al massimo 90 giorni", "tramite la porta 4100", "", "", "non nel token"],
				intro: "Per funzionare un servizio ha bisogno di due cose: il suo programma e la cartella con le sue impostazioni. Il programma va in un’immagine Docker, la cartella viene montata dall’esterno. Così nell’immagine non c’è mai una chiave e puoi usare la stessa immagine in ogni rete.",
				needs: [
					"Il comando `alligator` e Docker.",
					"Il progetto `my-stack` di «Primi passi» con il servizio `greeter`, avviato almeno una volta con `alligator dev`. Così nasce il file con le versioni esatte dei pacchetti, di cui il Dockerfile ha bisogno.",
				],
				steps: [
					{
						title: "Creare una rete per il server",
						text: "La rete `dev` è solo per il tuo computer. Per l’uso reale ne crei un’altra, con un root e una passphrase propri. Il tuo servizio vi riceve subito le sue impostazioni; lì ascolta su tutti gli indirizzi e non solo su 127.0.0.1. L’app key della rete è casuale e si trova in `app.key`. Git non prende questo file: salvane una copia insieme al root.",
					},
					{
						title: "Costruire l’immagine",
						text: "Il `Dockerfile` è già stato scritto da `alligator new service`. Compila in un primo container e mette nell’immagine solo il programma finito. Sul tuo server quindi non servono né Rust né Go.",
					},
					{
						title: "Avviare il container",
						text: "`-v` monta la cartella con le impostazioni come `/node`. Al primo avvio il servizio vi crea la sua chiave. Conserva questa cartella: senza, al prossimo avvio il servizio avrebbe un nuovo Peer ID. In Linux l’utente 1000 deve potervi scrivere; se il tuo numero utente è diverso, esegui prima `sudo chown -R 1000 networks/prod/greeter`.",
					},
					{
						title: "Dare un’identità all’altro computer",
						text: "Nessuno può ancora chiamare il servizio. Prima chi chiama mostra chi è. Qui facciamo la sua parte in un secondo terminale, in una cartella fuori dal progetto.",
					},
					{
						title: "Dargli un diritto",
						text: "Questo token permette esattamente a questo chiamante tutti i metodi che iniziano con `greeter.` e nient’altro. Vale al massimo 90 giorni. È firmato con il root della rete `prod`; il comando chiede la sua passphrase.",
					},
					{
						title: "Connettersi",
						text: "Copia `greeter.token` e `networks/prod/app.key` nella cartella di chi chiama. Il Peer ID è nell’output del container. `node connect` ricorda tutto; poi basta il nome del metodo.",
					},
					{
						title: "Con Docker Compose",
						text: "Invece dei comandi lunghi descrivi tutto in un file accanto a `project.json`. Altri servizi si aggiungono semplicemente, ognuno con la sua porta e la sua cartella.",
					},
					{
						title: "Sul server reale",
						text: "Vi porti l’immagine (per esempio tramite un registry) e la cartella `networks/prod/greeter`, che contiene anche l’app key. Apri la porta 4100 nel firewall e connettiti all’indirizzo del server invece che a 127.0.0.1. Il root resta da te.",
					},
				],
				test: [
					{
						title: "Chiamare",
						text: "Il metodo permesso risponde, ogni altro viene rifiutato dal servizio.",
					},
					{
						title: "Riavviare",
						text: "Il Peer ID resta lo stesso, perché la chiave è nella cartella.",
					},
					{
						title: "Fermare",
						text: "Il servizio chiude le sue connessioni e termina in meno di un secondo.",
					},
				],
			},
			kubernetes: {
				title: "Più istanze in Kubernetes",
				summary: "Usare un servizio in più copie dietro un unico indirizzo e scalarlo automaticamente.",
				goal: "Un servizio in più istanze dietro un indirizzo, che cresce con il carico e riceve una nuova versione senza interruzioni.",
				sides: ["Chiamante", "Load balancer", "Istanza 1", "Istanza 2"],
				notes: ["un indirizzo, un peer ID", "", "connessione successiva", "può arrivare a un’altra istanza", "stessa chiave, stessa risposta"],
				intro: "Tutte le istanze condividono una sola chiave. Dall’esterno sono quindi un unico nodo con un Peer ID e un indirizzo, e Kubernetes può avviare e fermare istanze come vuole. Va bene per servizi che non salvano nulla al loro interno, per esempio per convertire o calcolare.",
				needs: [
					"Il tutorial «Un servizio in Docker»: la rete `prod`, la chiave in `networks/prod/greeter` e la cartella di chi chiama con token e app key.",
					"Un cluster Kubernetes dalla versione 1.30 e `kubectl`. Per provare basta il cluster di Docker Desktop.",
				],
				steps: [
					{
						title: "Aumentare i limiti per IP",
						text: "Un nodo limita quanto arriva da un singolo indirizzo IP. Dietro Kubernetes vede spesso tutti i chiamanti con lo stesso indirizzo e dopo poche chiamate chiuderebbe la porta. Aggiungi quindi `limits`; i valori sono un inizio, adattali al tuo carico. `closeWaitS` stabilisce quanti secondi ha ancora una chiamata in corso quando Kubernetes ferma un’istanza; senza questa voce sono due.",
					},
					{
						title: "Costruire l’immagine",
						text: "Un cluster reale prende l’immagine da un registry: dalle allora un nome come `registry.example.com/greeter:1`, caricala con `docker push` e scrivi quel nome in `greeter.yaml`.",
					},
					{
						title: "Depositare impostazioni e chiave",
						text: "Il secret contiene `node.json`, `access.datalog`, `app.key` e `node.seed`. Se poi modifichi un file, ricrealo e riavvia le istanze con `kubectl rollout restart deployment/greeter`. Il secondo secret è ancora vuoto: più tardi ci andranno i token revocati.",
					},
					{
						title: "Scrivere la descrizione",
						text: "Due istanze con un load balancer davanti. Il piccolo container iniziale copia le impostazioni, perché il nodo scrive nella sua cartella e un secret è di sola lettura. `preStop` aspetta otto secondi prima di fermarsi, così nessuna chiamata va persa. `terminationGracePeriodSeconds` deve superare questi otto secondi e `closeWaitS` insieme, altrimenti Kubernetes termina l’istanza nel mezzo di una chiamata.",
					},
					{
						title: "Avviare",
						text: "L’indirizzo per chi chiama è sotto `EXTERNAL-IP`. In Docker Desktop usa 127.0.0.1.",
					},
					{
						title: "Scalare automaticamente",
						text: "Kubernetes avvia altre istanze quando la CPU supera in media il 70 %, qui al massimo dieci. Il tuo cluster ha bisogno del Metrics Server. Questo file lo abbiamo fatto solo controllare dal cluster, non provato sotto carico.",
					},
					{
						title: "Distribuire una nuova versione",
						text: "Kubernetes sostituisce le istanze una dopo l’altra e il servizio resta raggiungibile.",
					},
					{
						title: "Revocare un token",
						text: "Per esempio quando si perde un computer con un token. Il comando scrive tutte le revoche del tuo root nella cartella di `greeter`; da lì finiscono nel secret e dopo il riavvio ogni istanza le conosce, anche quelle future. `alligator node revocations put` qui non basta: raggiunge una sola istanza, e la cartella di quella è vuota dopo un riavvio. Se ti resta solo l’ID di revoca da `alligator token show`, indicalo al posto del file. Un secret contiene quasi 300 revoche.",
					},
					{
						title: "Ogni istanza con la propria chiave",
						text: "Se le istanze devono chiamarsi tra loro o tenere dati propri, usa questo StatefulSet al posto di `greeter.yaml`. Al primo avvio ogni istanza crea la propria chiave e la tiene nel suo volume. `dht` attiva la DHT, una rubrica comune delle istanze: così si trovano tramite il Peer ID, anche se cambia il loro IP. Il nome `greeter-peers` dà loro i primi contatti.",
					},
					{
						title: "Avviare le istanze",
						text: "Non mettere `node.seed` in questo secret, altrimenti tutte avrebbero la stessa chiave. `app.key` invece ci va, perché tutte sono nella stessa rete. Le revoche vengono dallo stesso secret di prima; dopo una modifica riavvia con `kubectl rollout restart statefulset/greeter-peers`. Per sapere se un’istanza è pronta controlla solo la porta, non la DHT, e lascia `publishNotReadyAddresses: true` e `podManagementPolicy: Parallel`: altrimenti al primo avvio le istanze si aspettano a vicenda, nel peggiore dei casi per sempre. Con un token per `admin.`, `alligator node dht lookup <peer-id>` mostra quale indirizzo indica la DHT.",
					},
					{
						title: "Buono a sapersi",
						text: "Una connessione resta con la sua istanza; solo la successiva viene distribuita. Inviti, revoche e modifiche tramite `alligator node …` valgono solo nell’istanza che li riceve: qui usa token del root e modifica i file. Se ogni istanza ha bisogno di dati propri, usa lo StatefulSet qui sopra; ognuna ha allora una chiave e un Peer ID propri. Lo stesso vale se il tuo servizio chiama a sua volta altri nodi: due chiamanti con la stessa chiave lì si scalzano a vicenda e alcune chiamate falliscono.",
					},
				],
				test: [
					{
						title: "Chiamare",
						text: "Con il token e l’app key del tutorial su Docker. Il Peer ID è lo stesso di lì.",
					},
					{
						title: "Scalare a mano",
						text: "Tutte e quattro le istanze rispondono allo stesso indirizzo. Se lo scaling automatico è attivo, poi cambia di nuovo il numero.",
					},
					{
						title: "Fare pulizia",
						text: "Così spariscono le istanze, l’indirizzo e i secret. La chiave in `networks/prod/greeter` resta.",
					},
					{
						title: "Togliere lo StatefulSet",
						text: "Serve solo se lo hai avviato. I volumi si eliminano a parte, e con loro spariscono le chiavi delle istanze.",
					},
				],
			},
			privacy: {
				title: "Protezione dei dati: durate, richieste di accesso, cancellazione",
				summary: "Vedere che cosa un nodo annota sugli altri, impostare le durate, rispondere a una richiesta di accesso e cancellare.",
				goal: "Un nodo il cui registro resta per il tempo che ti serve, e i due comandi per il giorno in cui qualcuno chiede dei suoi dati.",
				sides: ["Tu, al computer del nodo", "Nodo", "Secondo dispositivo"],
				notes: ["nuove durate, dal prossimo avvio", "", "tutto su questo peer ID", "cancellare ciò che non deve restare", "", "lo stesso attraverso la rete", "solo sul nodo stesso"],
				intro: "Un nodo tiene un registro di controllo: chiamate rifiutate, token non validi, connessioni respinte ed errori. Contiene pseudonimi invece dei peer ID, a volte un indirizzo IP, mai il contenuto di una chiamata. Anche questi possono essere dati su persone. Qui vedi che cosa annota il nodo, per quanto tempo resta e come rispondi quando qualcuno chiede i suoi dati o la loro cancellazione.",
				needs: ["Il tutorial «Il tuo primo nodo»: il nodo in `first-node` è in esecuzione nel terminale 1 e il secondo dispositivo lo ha già chiamato."],
				steps: [
					{
						title: "Vedere che cosa c’è nel registro",
						text: "Ogni riga: ora, tipo, pseudonimo del peer e di che cosa si trattava. L’indirizzo IP c’è solo per le connessioni. Il registro è in `audit/` accanto a node.json; il nodo tronca gli indirizzi IP dopo 7 giorni e cancella le voci dopo 30. Nell’app trovi lo stesso sotto «Registro».",
					},
					{
						title: "Impostare le durate",
						text: "Se te ne servono altre, indicale in giorni: `log.keepDays` (da 1 a 730) per l’intera voce, `log.ipDays` (da 0 a 730, al massimo quanto `keepDays`) per l’indirizzo IP completo; 0 lo tronca già alla scrittura. Poi riavvia il nodo nel terminale 1. Conservare più a lungo significa più dati sugli altri: per più di 30 giorni ti serve un motivo (GDPR, LPD). Durate più brevi cancellano al prossimo avvio ciò che è più vecchio; durate più lunghe non riportano indietro nulla. Nell’app sono due cursori nelle impostazioni del nodo.",
					},
					{
						title: "Rispondere a una richiesta di accesso",
						text: "Se qualcuno chiede che cosa hai su di lui, ti serve il suo peer ID. Il comando mostra in JSON tutto ciò che questo nodo ha salvato al riguardo: voci del registro, token, chiavi, inviti, indirizzi e connessioni aperte. Più nodi li interroghi uno per uno.",
					},
					{
						title: "Cancellare",
						text: "`deleted` conta ciò che non c’è più, `retained` ciò che resta. Le voci del registro restano fino alla fine della loro durata, perché servono alla sicurezza; `log-until` dice quando se ne va l’ultima (millisecondi dal 1970). Con il token sparisce anche l’accesso, finché il dispositivo non lo presenta di nuovo. Se non deve più poterlo fare, revoca il token.",
					},
					{
						title: "Annotare gli accessi, solo se devi",
						text: "Di suo il nodo non annota chi era connesso e che cosa è stato chiamato. Se devi poterlo dimostrare, per esempio con dati sanitari, lo attivi con `log.access` e riavvii il nodo. `open` indica una connessione, `call` una chiamata con il nome del metodo, mai il contenuto. Le due righe con `local` e `admin.log` sei tu. Sono molti più dati sugli altri: di’ alle persone che lo fai. Per queste voci valgono le stesse durate, e non scacciano mai le chiamate rifiutate. Con `log.access=false` lo disattivi; nell’app è un interruttore sotto i due cursori.",
					},
					{
						title: "Una panoramica per il tuo registro",
						text: "Molte aziende devono annotare quali dati trattano e a quale scopo (art. 30 GDPR, art. 12 LPD). `alligator privacy report` ne dà la base: per ogni nodo che cosa salva, dove, per quanto tempo e chi lo riceve. Il comando legge solo node.json, il nodo non deve essere in esecuzione; in un progetto prende tutti i nodi. Lo scopo, la base giuridica e il responsabile li conosci solo tu: all’inizio ci sono righe da completare. Chiavi, token e peer ID non ci sono mai. Con `--json` lo possono leggere i programmi.",
					},
				],
				test: [
					{
						title: "Attraverso la rete non funziona",
						text: "Altrimenti chi prende il controllo di un nodo da lontano potrebbe far cancellare le proprie tracce con una durata breve. Prova: il nodo permette la gestione da remoto, il secondo dispositivo ne ha persino il diritto, eppure il nodo rifiuta nuove durate. Nel frattempo riavvialo nel terminale 1.",
					},
					{
						title: "Il tentativo è nel registro",
						text: "Poi disattivi di nuovo la gestione da remoto.",
					},
				],
			},
			performance: {
				title: "Misure: Alligator e HTTPS",
				summary: "Le stesse chiamate con Alligator e con HTTPS, misurate sullo stesso computer.",
				goal: "Le misure di Alligator e HTTPS fianco a fianco, e il programma con cui le prendi sul tuo computer.",
				sides: ["Chiamante", "Nodo", "Server HTTPS"],
				notes: ["un breve testo all’andata", "… e al ritorno", "", "lo stesso con HTTPS", ""],
				intro: "Quante chiamate gestisce un nodo? Un programma del repository lo misura e fa le stesse chiamate anche con HTTPS, per dare un riferimento ai numeri. Si confronta solo la chiamata in sé, su una connessione diretta e cifrata. Trovare altri nodi e passare per router o per un relay non ne fanno parte.",
				needs: ["Per misurare da te: Rust 1.101 e Go 1.27 o più recenti."],
				charts: [
					{ title: "Una chiamata dopo l’altra", text: "Chiamate al secondo. Ognuna parte dopo la risposta alla precedente.", unit: "/s" },
					{ title: "64 chiamate insieme", text: "Chiamate al secondo. Alligator e HTTP/2 usano per questo una connessione, HTTP/1.1 ne apre 64.", unit: "/s" },
					{ title: "Tempo di risposta con 64 chiamate insieme", text: "Millisecondi, meno è più veloce. Primo valore: metà delle risposte è arrivata in questo tempo. Secondo: 99 su 100.", unit: " ms" },
					{ title: "Velocità di trasferimento", text: "Quanti dati passano al secondo su una connessione, in pezzi da 60 KiB. Con Alligator è uno stream.", unit: " MB/s" },
					{ title: "Nuova connessione con una chiamata", text: "Millisecondi, meno è più veloce. Con Alligator (profilo `pq`) i due lati si verificano a vicenda, con HTTPS solo il chiamante verifica il server.", unit: " ms" },
				],
				steps: [
					{ title: "Misurare tutto", text: "Scarica il repository. Il programma compila prima ciò che gli serve e poi misura per circa 12 minuti. Ogni misura viene fatta tre volte, conta il valore mediano. Non far girare altro di pesante. I tuoi valori saranno diversi: dipendono dal computer." },
					{ title: "Misurare solo una parte", text: "`--only` sceglie i linguaggi, `https` aggiunge HTTPS. `--what` sceglie la misura: `one`, `many`, `data` o `dial`." },
				],
				test: [
					{ title: "Una prova veloce", text: "Con `--quick` ogni misura viene fatta una sola volta e in breve. Mostra che tutto funziona; i valori non contano." },
				],
			},
			"load-balancing": {
				title: "Bilanciamento del carico",
				summary: "Tre nodi offrono lo stesso metodo; le chiamate vanno a quello con più spazio, a un gruppo o a una zona.",
				goal: "Tre nodi con lo stesso metodo, e chiamate che vanno al meno carico, si limitano a una zona e sopravvivono alla caduta di un nodo.",
				sides: ["Chiamante", "a", "b", "c"],
				notes: ["a ha più spazio", "", "con --group zone:de: solo c", "", "a cade", "b subentra", ""],
				intro: "I nodi possono comunicare quanto sono occupati. Una chiamata che più nodi potrebbero prendere va allora a quello con più spazio. Puoi dire cosa serve alla chiamata, per esempio una GPU, e limitarla a un gruppo di nodi, per esempio una zona come `zone:ch`.",
				needs: ["Il comando `alligator`.", "Node.js 26 o più recente e la libreria TypeScript."],
				steps: [
					{
						title: "Creare un servizio e un root",
						text: "Il programma scritto da `alligator new service` avvia un nodo. Qui gira tre volte, ogni volta con altre impostazioni; la cartella preparata `node` resta inutilizzata.",
					},
					{ title: "Creare tre nodi", text: "Stesso root, una cartella e una porta ciascuno. Il primo nodo crea un’app key casuale; gli altri la ricevono dal suo file `a/app.key`." },
					{
						title: "Attivare i rapporti di carico",
						text: "Aggiungi `\"load\": true` in `a/node.json`, `b/node.json` e `c/node.json`. Senza, un nodo non comunica nulla.",
					},
					{
						title: "Scrivere il metodo",
						text: "Sostituisci il contenuto di `methods.ts`. Il metodo è lo stesso su ogni nodo; risponde con il nome della cartella del suo nodo.",
					},
					{
						title: "Avviare i tre nodi",
						text: "Un terminale ciascuno, tutti nella cartella `lb`. `alligator run` avvia un servizio con l’unica cartella che contiene le sue impostazioni. Per più nodi avvia tu il programma e dagli il percorso di ogni `node.json`.",
					},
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
						text: "`must` dice cosa deve avere un nodo, `should` cosa sarebbe meglio e `important` cosa conta di più nel confronto. Qui nessun nodo ha una GPU, quindi nessun fornitore va bene (503).",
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
			"port-forwarding": {
				title: "Inoltrare porte: SSH e altri programmi",
				summary: "Raggiungere attraverso un nodo un programma che non conosce Alligator: SSH, un database, un server web nella rete di casa.",
				goal: "Un accesso SSH che passa dal tuo nodo, senza che la porta di SSH sia aperta sulla rete, e un token che non serve a nient’altro.",
				sides: ["Client SSH", "Secondo dispositivo", "Nodo", "Server SSH"],
				notes: ["solo su questo computer", "con il token per «ssh»", "il nodo si connette", "i byte di SSH", "", "un’altra destinazione", "non nel token: rifiutato"],
				intro: "Un nodo può condurre i suoi peer a programmi in esecuzione sul suo computer o nella sua rete. Dà loro un nome in node.json; tutto il resto rimane chiuso, perché chi chiama indica solo il nome, mai un indirizzo. La connessione è cifrata, passa anche attraverso i router e tramite un relay, e per ognuna serve il diritto. L’esempio usa SSH; con un database o un server web funziona allo stesso modo. Va solo con TCP.",
				needs: ["Il tutorial «Il tuo primo nodo»: la cartella `first-node` con il nodo e il secondo dispositivo in `device-b`.", "Il comando in una versione successiva a `2.0.0-alpha.1`. Quello fornito con l’app `0.1.0` (release su GitHub) è abbastanza recente; altrimenti compilalo dal repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.", "Un server SSH sul computer del nodo. Se non ce l’hai, prendi un altro programma con una porta TCP."],
				steps: [
					{
						title: "Indicare la destinazione",
						text: "Ferma il nodo, aggiungi `forward` in `node.json` e riavvialo. Il nome lo scegli tu, la destinazione è `<host>:<port>`. La nota di `node check` è importante: il server SSH vede solo il tuo nodo, non il dispositivo che c’è dietro. SSH chiede comunque una chiave o una password. Alcuni database non lo fanno quando arrivi da 127.0.0.1; allora li protegge solo il token.",
					},
					{
						title: "Un token solo per questa destinazione",
						text: "`--forward ssh` permette questo inoltro e nient’altro, nemmeno un altro metodo del nodo. Più destinazioni le indichi con più `--forward`.",
					},
					{
						title: "Ricordare il nodo",
						text: "Con `node connect` il secondo dispositivo ricorda indirizzo, token e app key nella sua cartella. Lì gli altri comandi fanno poi a meno di queste indicazioni.",
					},
					{
						title: "Attraverso una porta",
						text: "Il comando ascolta sulla porta 2222, solo su questo computer, e conduce ogni connessione alla destinazione. Finché è in esecuzione, ogni programma su questo computer può usare la porta. Con un altro indirizzo, per esempio `--listen 0.0.0.0:2222`, possono farlo anche altri computer, con il tuo diritto; il comando te ne avverte.",
					},
					{
						title: "Oppure senza porta, solo per SSH",
						text: "SSH può far passare la sua connessione da un comando. Allora sul tuo computer non c’è nessuna porta aperta e basta `ssh home`; `scp`, `sftp` e `git` funzionano allo stesso modo. Al posto di `<path>` metti il percorso completo, su Windows con `/` invece di `\\`.",
					},
				],
				test: [
					{ title: "Un’altra destinazione viene rifiutata", text: "Il token vale solo per `ssh`. Il dispositivo non viene a sapere quali altre destinazioni ha il nodo. Il rifiuto è nel log di audit del nodo." },
					{
						title: "La revoca chiude anche ciò che è in corso",
						text: "Lascia aperta una sessione SSH e revoca il token. Il nodo la chiude in circa due secondi. Lo stesso succede quando il token scade.",
					},
				],
			},
			quic: {
				title: "QUIC accanto a TCP",
				summary: "Rendere un nodo raggiungibile anche via QUIC e vedere su cosa passa una connessione.",
				goal: "Un nodo raggiungibile sulla stessa porta via TCP e via QUIC, e una chiamata che prende QUIC e ripiega su TCP dove UDP non passa.",
				sides: ["Secondo dispositivo", "Nodo"],
				notes: ["prima QUIC", "", "", "", "qui non risponde nessuno", "dopo 250 ms anche TCP", "", ""],
				intro: "QUIC consegna i dati in modo affidabile come TCP, ma passa su UDP. Ogni chiamata ha un flusso proprio: se un pacchetto si perde, aspetta solo la chiamata a cui appartiene. Con TCP aspettano tutte. Attivi QUIC con un secondo indirizzo in node.json; metodi, token e cifratura restano gli stessi. Lo sanno fare i nodi in Rust e Go, il comando `alligator` e l’app. Node.js e i browser saltano l’indirizzo e prendono TCP o WebSocket.",
				needs: [
					"Il tutorial «Il tuo primo nodo»: la cartella `first-node` con il nodo e il secondo dispositivo in `device-b`.",
					"Il comando in una versione successiva a `2.0.0-alpha.1`. Finché non esce, compilalo dal repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`. Per questo Rust ha bisogno di un compilatore C.",
				],
				panels: "Pacchetti persi:",
				charts: [
					{ title: "Una chiamata dopo l’altra", text: "Millisecondi, meno è più veloce. Primo valore: metà delle risposte è arrivata in questo tempo. Secondo: 99 su 100. Per tutte le misure qui, due nodi girano sotto Linux sullo stesso computer; un pacchetto impiega 20 ms tra andata e ritorno, e la parte scelta sopra si perde in ogni direzione.", unit: " ms" },
					{ title: "Tempo di risposta con 200 chiamate al secondo", text: "Millisecondi come sopra. Ogni chiamata parte al suo momento, anche se le precedenti aspettano ancora la risposta.", unit: " ms" },
					{ title: "64 chiamate insieme", text: "Millisecondi come sopra, su una connessione. Senza ritardo, sullo stesso computer, conta il lavoro del nodo: lì Rust gestisce 129 000 chiamate al secondo via TCP e 30 000 via QUIC, Go 96 000 e 31 000.", unit: " ms" },
					{ title: "Velocità dei dati", text: "Quanti dati passano in uno stream al secondo, in pezzi da 60 KiB.", unit: " MB/s" },
					{ title: "Nuova connessione con una chiamata", text: "Millisecondi; metà è stata così veloce. Comprende l’intero handshake (profilo `pq`).", unit: " ms" },
				],
				steps: [
					{ title: "Aggiungere il secondo indirizzo", text: "Ferma il nodo, completa `listen` in `node.json` e riavvialo. `/udp/4100/quic-v1` significa QUIC sulla porta UDP 4100. Il numero può essere lo stesso di TCP. Lascia l’indirizzo TCP, per chi non sa usare QUIC o si trova in una rete che blocca UDP." },
					{ title: "Creare di nuovo il ticket", text: "Un ticket contiene gli indirizzi che il nodo aveva quando è stato creato. Quello nuovo li contiene entrambi. Chi cerca il nodo solo con il Peer-ID trova entrambi gli indirizzi nella DHT; la ricerca nella LAN (mDNS) dà solo quello di TCP." },
					{ title: "Guardare chi si collega", text: "`node peers --live` mostra ogni connessione quando si apre o si chiude. La fine della riga dice su cosa passa: `over=quic`, `over=tcp` o `over=ws`. Il tuo comando parla con il nodo sullo stesso computer e compare come `local`. Lascialo in esecuzione." },
					{ title: "Chiamare il nodo", text: "Il secondo dispositivo ha ora due indirizzi e comincia con QUIC. Se lì nessuno risponde per 250 ms, prova anche TCP; resta la connessione pronta per prima. Le ultime due righe compaiono nel terminale 2." },
					{ title: "Su un server", text: "Con `0.0.0.0` il nodo accetta connessioni dalla rete. Il firewall deve allora lasciar passare la porta 4100 per TCP e per UDP; con Docker le pubblichi entrambe: `-p 4100:4100 -p 4100:4100/udp`. Se sotto Linux un nodo in Go segnala un buffer di ricezione piccolo, funziona lo stesso; l’indirizzo nel messaggio dice come ingrandirlo. Se un nodo non deve mai collegarsi ad altri via QUIC, il suo node.json contiene `\"connect\": { \"quic\": false }`." },
				],
				test: [
					{ title: "Senza UDP passa su TCP", text: "Per QUIC la chiamata riceve una porta su cui nessuno ascolta, come dietro un firewall che blocca UDP. Dura un quarto di secondo in più, e il terminale 2 mostra `over=tcp`." },
				],
			},
			"network-key": {
				title: "Rinnovare la chiave di rete",
				summary: "Qualcuno se n’è andato o un dispositivo è sparito: dare alla rete una nuova chiave che si diffonde da sola.",
				goal: "Una rete con una nuova chiave, in cui un servizio escluso non raggiunge più nessuno, mentre tutti gli altri continuano senza interruzioni.",
				sides: ["Tu", "greeter", "guests"],
				notes: ["nuovo file accanto a node.json", "appena entrambi sono connessi", "la nuova chiave: guests ha un token valido", "", "guests è escluso", "nessuna risposta più"],
				intro: "Tutti i nodi di una rete hanno la stessa app key. Chi la conosce li trova e vede quando sono in funzione. Con essa non può chiamare nulla; per quello serve un token. Quando una persona o un dispositivo se ne va, non deve più nemmeno trovare i nodi: dai alla rete una nuova chiave. Vale dopo 7 giorni e fino ad allora passa di nodo in nodo, a tutti quelli con un token valido. Gli esclusi non la ricevono.",
				needs: [
					"Il tutorial «Più servizi in un progetto»: il progetto `my-stack` con `greeter` e `guests`; `alligator dev` è in esecuzione nel terminale 1.",
					"Il comando in una versione successiva a `2.0.0-alpha.1`. Finché non esce, compilalo dal repository: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.",
				],
				steps: [
					{
						title: "Vedere che cosa vale",
						text: "Il nodo in esecuzione dice da quando vale la sua chiave, chi può rinnovarla e chi è escluso. La chiave stessa non la mostra mai.",
					},
					{
						title: "Creare una nuova chiave",
						text: "Il comando chiede la passphrase della rete, perché il rinnovo è firmato con il root. Per 7 giorni non cambia nulla. Un dispositivo rimasto spento più a lungo entra ancora con la vecchia chiave fino a 90 giorni dopo il cambio e intanto prende quella nuova.",
					},
					{
						title: "Escludere qualcuno",
						text: "Al posto di un servizio va bene anche un peer ID. Appena i nodi lo sanno, chiudono la connessione e non ne accettano più. L’escluso può ancora trovarli finché non vale la nuova chiave. Se qualcosa è stato rubato, aggiungi `--fast`: allora vale dopo un’ora. Chi in quel momento è spento trova poi gli altri solo tramite indirizzi che conosce. Con `--readmit` riammetti qualcuno. Un’esclusione resta anche se più tardi escludi chi l’ha decisa; dopo un furto guarda quindi l’elenco e riammetti chi è stato escluso dal ladro.",
					},
					{
						title: "Sui server",
						text: "Un server non è sul tuo computer, quindi copi lì il file. Ne basta uno, se è connesso agli altri: passa la chiave agli altri, senza riavvio. In Kubernetes anche `renewals.key` va nel secret. Ciò che un’istanza viene poi a sapere dalle altre lo dimentica al riavvio e lo chiede di nuovo.",
					},
					{
						title: "Nodi di persone, senza progetto",
						text: "Dove qualcuno fa entrare altri con inviti, la rete non ha un root. Lì la chiave la rinnova il nodo che invita: con `node key`, oppure nell’app sotto «Accesso», «Chiave di rete». Se segnali come perso un tuo dispositivo, lo fa da solo, e la nuova chiave vale dopo un’ora. Segnalalo in fretta e su ognuno dei tuoi dispositivi: fino ad allora un ladro può farci tutto ciò che puoi fare tu, anche escludere gli altri tuoi dispositivi. Se lo ha già fatto presso uno dei tuoi ospiti, a quest’ultimo servono un nuovo invito e una nuova cartella.",
					},
				],
				test: [
					{
						title: "L’escluso non entra più",
						text: "Il suo token vale ancora, ma fallisce già la connessione stessa. Il perché non lo viene a sapere.",
					},
					{
						title: "Riammettere",
						text: "Anche questo crea una nuova chiave. `guests` ha comunque bisogno di un token; il suo vale ancora.",
					},
				],
			},
			browser: {
				title: "Nel browser via WebSocket",
				summary: "Una pagina web statica si connette a un nodo e chiama i suoi metodi, stream compresi.",
				goal: "Una pagina web che si collega al tuo nodo via WebSocket, chiama i suoi metodi e annulla uno stream, senza mai vedere una chiave di root.",
				sides: ["Server web", "Pagina nel browser", "Nodo"],
				notes: ["solo la pagina, nessuna chiave", "con ticket e token", "", "", "", "", "Cancel lo ferma"],
				intro: "La libreria TypeScript funziona anche nei browser. Una pagina si connette via WebSocket con un ticket e un token; non tiene mai una chiave di root. Se la pagina è servita in https, anche il nodo deve essere raggiungibile in modo cifrato: a un indirizzo con `/tls/ws` o dietro un reverse proxy con TLS.",
				needs: ["Il comando `alligator`.", "Node.js 26 o più recente, git, Python (o un altro server web statico) e un browser."],
				steps: [
					{
						title: "Costruire la libreria e la pagina",
						text: "La libreria diventa JavaScript semplice senza bundler; la pagina è l’esempio del repository.",
					},
					{
						title: "Creare il nodo",
						text: "Un servizio in una cartella sua, così il server web non serve mai `node.seed` né il root. I metodi vengono dall’esempio del repository. `my-net` è l’app key già inserita nella pagina. Il comando avvisa che si può indovinare; per provare sul tuo computer basta.",
					},
					{
						title: "Inserire root, indirizzi e origine",
						text: "In `web-node/node/node.json`: `roots` riceve l’ID appena mostrato da `root init`. `listen` riceve due indirizzi, quello con `/ws` è per i browser. `ws.origins` consente la pagina; senza, il nodo rifiuta ogni browser.",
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
