import type { Dict } from "./en"

export const fr: Dict = {
	nav: { start: "Premiers pas", spec: "Spécification", api: "API", examples: "Exemples", app: "App", downloads: "Téléchargements", main: "Menu principal", language: "Langue", repo: "Code source sur GitHub" },
	skip: "Aller au contenu",
	preview: "Aperçu : ce site n’est pas encore publié.",
	code: { copy: "Copier", copied: "Copié" },
	home: {
		title: "Alligator – RPC pair à pair sécurisé",
		description:
			"Alligator v2 : RPC pair à pair sécurisé. Les nœuds offrent des méthodes, des jetons Biscuit décident qui peut appeler quoi ; Noise et ML-KEM ; natif en TypeScript, Go et Rust.",
		kicker: "Alligator v2 · version préliminaire {version}",
		h1: "RPC pair à pair sécurisé",
		lead: "Les nœuds offrent des méthodes, et des jetons Biscuit décident qui peut appeler quoi. Les connexions sont chiffrées avec Noise et, par défaut, aussi avec ML-KEM, résistant aux ordinateurs quantiques. Natif en TypeScript, Go et Rust, sans FFI, avec la commande {cmd} et une application de bureau.",
		start: "Commencer",
		readSpec: "Lire la spécification",
		pagesLabel: "Pages",
		pages: {
			spec: "Le protocole complet, avec sommaire et recherche .",
			api: "Chaque fonction et chaque type de TypeScript, Go et Rust, tirés du code.",
			start: "Installer, un premier projet en TS, Go et Rust, les flux.",
			app: "Guides pas à pas pour l’application de bureau.",
			examples: "Premier nœud, méthodes en TS, Go et Rust, flux, invitations.",
			downloads: "Application et commande : avec la première version publiée.",
		},
		whatTitle: "Ce qu’il fait",
		features: [
			["Appels", "Une seule primitive pour l’appel, la notification et les flux source, sink et duplex, avec crédits, annulation et délais. Les arguments sont vérifiés selon les schémas de $describe."],
			["Droits", "Des jetons Biscuit avec Datalog décident qui peut appeler quoi : par méthode ou préfixe, via des groupes, pour une durée limitée, révocables."],
			["Chiffrement", "Noise IK de bout en bout. Le profil par défaut pq ajoute ML-KEM-768 contre les ordinateurs quantiques et des sceaux ML-DSA-65 sur les jetons. Peu de trafic : une poignée de main classique prend 222 octets."],
			["Se trouver", "Enregistrements d’adresses et tickets signés, mDNS dans le réseau local, relais, hole punching, redirection de ports, IPv6 et WebSocket, aussi depuis le navigateur."],
			["Invitations", "Un lien ou un code QR avec un code à usage unique ; les deux côtés comparent un nombre. Vos propres appareils sont liés."],
			["Répartition de charge", "Les appels vont au fournisseur le moins chargé qui répond aux besoins de l’appel, au choix dans des groupes et des zones."],
			["Protection des données", "Un journal d’audit pseudonyme à courte conservation, avec export et suppression par pair (RGPD, LPD suisse)."],
		],
		command:
			"La commande {cmd} démarre des nœuds avec le moteur {rust}, {node} ou {go}, les gère et émet racines, jetons et tickets. L’application de bureau fait de même avec une interface ; ses clés restent dans sa partie Rust.",
		getTitle: "Installer",
		getText: "Le protocole est une version préliminaire (spécification {version}). Aucun paquet n’est encore publié ; ces commandes fonctionneront dès la première version.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 24.12 ou plus récent ; fonctionne aussi dans le navigateur via WebSocket." },
		go: { label: "Go", note: "Nom du paquet : alligator." },
		rust: { label: "Rust (crates.io)", note: "Dans le code : use alligator::*;" },
		cli: { label: "Commande alligator", note: "Démarre et gère des nœuds, émet racines, jetons et tickets." },
	},
	downloads: {
		title: "Téléchargements",
		description: "L’application de bureau Alligator, la commande alligator et les bibliothèques : avec la première version publiée.",
		comingTitle: "Avec la première version publiée",
		comingText: "Rien n’est encore publié. Avec la première version, vous trouverez ici :",
		app: "l’application de bureau, avec installateur et mises à jour signées ;",
		cmd: "la commande alligator.",
		libsTitle: "Bibliothèques et commande",
		libsText: "Voici les noms des paquets pour la première version :",
	},
	spec: {
		title: "Spécification",
		description:
			"La spécification du protocole Alligator v2 : identité, poignée de main, appels, droits, gestion, traversée NAT, protection des données.",
		kicker: "Spécification · version préliminaire {version}",
		license:
			"« {title} », contributeurs d’Alligator, sous licence {cc}. Présentée ici sans modification, convertie de Markdown en HTML. Les exemples de code qu’elle contient peuvent aussi être utilisés sous MIT OR Apache-2.0 ; le nom « Alligator » n’est pas sous licence.",
		licenseTranslated:
			"« {title} », traduite de l’original allemand par les contributeurs d’Alligator, sous licence {cc}. Convertie de Markdown en HTML. Les exemples de code qu’elle contient peuvent aussi être utilisés sous MIT OR Apache-2.0 ; le nom « Alligator » n’est pas sous licence.",
		side: "Recherche et sommaire",
		search: "Rechercher dans la spécification",
		searchHint: "p. ex. {word}",
		none: "Aucun résultat.",
		one: "1 section trouvée.",
		many: "{n} sections trouvées.",
		more: "{n} sections trouvées, les {shown} premières affichées.",
		contents: "Sommaire",
		contentsLabel: "Sommaire de la spécification",
		anchor: "Lien vers {title}",
		onlyGerman: "Pour l’instant uniquement en allemand",
		onlyGermanText:
			"Il n’existe pas encore de version française de la spécification : le texte ci-dessous est l’original allemand. La recherche et le sommaire utilisent ses mots allemands ; votre navigateur peut traduire le texte pour vous.",
		original: "original allemand",
		translated: "Traduction",
		translatedText:
			"Ceci est une traduction de l’{original}. En cas de divergence, le texte allemand fait foi.",
		fallback: "Pas encore en français",
		fallbackText:
			"Il n’existe pas encore de version française de la spécification : voici la traduction anglaise de l’{original}. En cas de divergence, le texte allemand fait foi ; votre navigateur peut traduire la page pour vous.",
		behind:
			"L’{original} a changé depuis cette traduction de la version préliminaire {from} ; les dernières modifications n’existent pour l’instant qu’en allemand.",
	},
	api: {
		title: "Référence de l’API",
		description: "Référence des bibliothèques Alligator pour TypeScript, Go et Rust, générée à partir de leur code.",
		lead: "Chaque fonction, type et constante publics des trois bibliothèques, lus dans le code et ses commentaires à chaque construction de ce site.",
		translated: "Traduction",
		translatedText: "Les descriptions sont traduites des commentaires anglais du code. En cas de divergence, la {original} fait foi. Les noms, les signatures et le code restent tels quels.",
		original: "version anglaise",
		untranslated: "Texte original anglais, pas encore traduit",
		alsoIn: "Aussi en",
		library: "API {name}",
		count: "{n} entrées dans {m} {unit}",
		modules: "modules",
		files: "fichiers",
		moduleList: "Modules",
		fileList: "Fichiers",
		install: "Installer",
		use: "Dans le code",
		search: "Rechercher dans l’API {name}",
		searchHint: "p. ex. call",
		none: "Aucun résultat.",
		one: "1 entrée trouvée.",
		many: "{n} entrées trouvées.",
		more: "{n} entrées trouvées, les {shown} premières affichées.",
		source: "Source",
		sourceOf: "Source de {name} sur GitHub",
		contents: "Sommaire",
	},
	app: {
		title: "Application de bureau",
		get: "L’application arrive avec la première version : {downloads}.",
	},
	start: {
		title: "Premiers pas",
		description: "Premiers pas avec Alligator : l’installer, créer un réseau et un nœud, écrire des méthodes en TypeScript, Go ou Rust, les essayer avec la commande alligator ou l’application, puis démarrer un second nœud.",
		lead: "Votre premier nœud en cinq étapes : installer Alligator, créer un réseau, démarrer un nœud avec vos propres méthodes en TypeScript, Go ou Rust, l’essayer avec la commande {cmd} ou l’application, puis en ajouter un second.",
		notYet: "Rien n’est encore publié sous forme de paquet : les commandes d’installation fonctionneront avec la première version. D’ici là, les exemples du dépôt s’exécutent avec son code.",
		installTitle: "1. Installer Alligator",
		installText: "La commande {cmd} crée des réseaux et des nœuds et appelle des méthodes. Avec la première version, elle sera disponible sous {downloads} ; avec Rust, cela fonctionne aussi ainsi :",
		installApp: "Si vous préférez cliquer, prenez l’application de bureau, également sous {downloads}. Pour votre projet, il vous faut en outre Node.js 24.12 ou plus récent, Go ou Rust.",
		netTitle: "2. Créer un réseau et un nœud",
		netText: "Dans un nouveau dossier {folder} : {rootInit} crée le root, la clé maîtresse de votre réseau, et demande une phrase secrète qui le chiffre. {nodeInit} crée un nœud qui fait confiance à ce root et écoute sur le port 4100 de cet ordinateur.",
		netFiles: "Le dossier contient ensuite {root} (le root, secret), {rootId} (son identifiant public), {seed} (la clé du nœud : ne jamais la transmettre ni la commiter), {json} (les réglages) et {datalog} (qui peut appeler quoi).",
		projectTitle: "3. Écrire des méthodes et démarrer le nœud",
		projectText: "Choisissez votre langage. Le même dossier {folder} devient un projet ; son programme démarre le nœud à partir de {json} avec deux méthodes à lui : {hello} répond une fois, {count} est un flux qui envoie des nombres l’un après l’autre, puis un résultat.",
		language: "Langage de programmation",
		setup: "Créer le projet",
		run: "Lancer",
		started: "Chacun des trois programmes s’annonce ainsi et tourne jusqu’à ce que vous l’arrêtiez avec Ctrl+C :",
		output: "Sortie",
		tryTitle: "4. Essayer",
		tryText: "Laissez le nœud tourner et ouvrez un second terminal dans le dossier {folder}. La commande et l’application atteignent le nœud par {json}, via son accès local sur cet ordinateur ; aucun token n’est nécessaire pour cela.",
		cliTitle: "Avec la commande alligator",
		methodsText: "Quelles méthodes le nœud propose-t-il ? Les vôtres figurent parmi les méthodes intégrées ({admin}, {node}) :",
		callText: "Appelez ensuite {hello} et {count}. Les arguments sont du JSON, sinon du texte : world devient le texte \"world\", 3 le nombre 3.",
		appTitle: "Avec l’application",
		appSteps: [
			"Dans l’espace de travail « Nœuds », cliquez sur « Connecter un appareil ».",
			"Sous « Ou un nœud sur cet ordinateur (node.json) », choisissez le fichier {json} du dossier {folder} et cliquez sur « Connecter ».",
			"Sélectionnez le nœud dans la liste. {hello} et {count} figurent sous « Méthodes » : cliquez sur {hello}, saisissez world et cliquez sur « Essayer ». La réponse s’affiche en dessous.",
			"Pour {count}, saisissez un nombre : les nombres arrivent l’un après l’autre, le résultat à la fin.",
		],
		secondTitle: "5. Un second nœud",
		secondText: "Tout nœud avec la même clé d’application et le même root fait partie de votre réseau. Créez-en un second dans le sous-dossier {second}, sur le port 4101 :",
		secondRun: "Lancez le même programme dans un autre terminal, cette fois avec son {json} :",
		balanceText: "Deux nœuds proposent maintenant {hello}. Avec {balance}, la commande répartit l’appel et appelle le nœud au coût le plus bas ; {candidates} affiche à la place le classement des deux nœuds.",
		secondApp: "Dans l’application, vous connectez le second nœud de la même façon. Pour une méthode que les deux proposent, « Répartition de charge : candidats » affiche les deux nœuds, et « Appeler en distribué » en choisit un.",
		tokensText: "Pour que des nœuds puissent s’appeler entre eux, ils reçoivent des droits : sous forme de token de votre root ou par une invitation. Pour en savoir plus : {firstNode} et {invitations}.",
		moreTitle: "Pour aller plus loin",
		streamsText: "{count} est une source : le fournisseur envoie des items puis un résultat. Il existe aussi call (comme {hello}), notify (sans réponse), sink (l’appelant envoie des items) et duplex (les deux envoient). Un exemple avec les cinq types : {ts}, {go}, {rust}.",
		tutorial: "Tutoriel",
		apiRef: "Référence de l’API",
	},
	examples: {
		title: "Exemples",
		description: "Tutoriels pas à pas pour Alligator : premier nœud, méthodes en TypeScript, Go et Rust, flux, invitations, répartition de charge, navigateur.",
		lead: "Des tutoriels pas à pas : ce qu’il faut installer, quels fichiers écrire, comment démarrer et comment vérifier que tout fonctionne. Chaque étape a été exécutée avec le code actuel ; sur votre ordinateur, les ID de pair, tickets et jetons seront différents.",
		all: "Tous les exemples",
		need: "Ce qu’il vous faut",
		needs: {
			cli: "La commande `alligator`. Avant la première version, compilez-la depuis le dépôt (il faut Rust ; cela prend plusieurs minutes) :",
			ts: "Node.js 24.12 ou plus récent et la bibliothèque TypeScript. Avant la première version, clonez le dépôt une fois et construisez la bibliothèque (`npm run build`, à refaire après chaque `git pull`) ; dans votre projet, `npm install /path/to/alligator/js` la relie ensuite (`/path/to/alligator` est le dossier du clone) :",
			go: "Go 1.27 ou plus récent. `go get alligator.is/go` fonctionne déjà : il prend le module dans le dépôt.",
			rust: "Rust 1.89 ou plus récent. Avant la première version, `cargo add` prend la crate dans le dépôt.",
		},
		terminals: "Les commandes s’exécutent dans un terminal ; l’étiquette de chaque bloc dit lequel (le terminal 1 exécute le nœud, le terminal 2 lui parle). Sous Windows, utilisez PowerShell ; dans Git Bash, lancez d’abord `export MSYS_NO_PATHCONV=1`, sinon il transforme les adresses comme `/ip4/…` en chemins de fichiers. `root init` demande une phrase secrète qui chiffre la clé du root ; les scripts peuvent la mettre dans `ALLIGATOR_PASSPHRASE`. La commande parle allemand sur les systèmes allemands et anglais partout ailleurs ; les sorties montrées ici sont en anglais.",
		steps: "Pas à pas",
		test: "Essayer",
		stop: "Arrêter et nettoyer",
		stopText: "Appuyez sur Ctrl+C dans chaque terminal qui exécute un nœud. Les dossiers contiennent des secrets : `node.seed`, `*.root`, `admin.seed` et les fichiers de jetons, ainsi que, à côté de chaque node.json, les dossiers que le nœud crée (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Ne les versionnez jamais ; un `.gitignore` pour le projet :",
		output: "Sortie",
		terminal: "Terminal {n}",
		readOn: "Pour aller plus loin",
		inRepo: "Dans le dépôt :",
		items: {
			"first-node": {
				title: "Votre premier nœud",
				summary: "Créer un root et un nœud, le démarrer et laisser un deuxième appareil l’appeler.",
				intro: "Un nœud offre des méthodes à ses pairs. Le root est votre clé maîtresse : les nœuds lui font confiance, et les jetons qu’il signe décident qui peut appeler quoi. Ici, vous créez les deux avec la commande alligator, démarrez le nœud, l’examinez et laissez entrer un deuxième appareil.",
				needs: ["La commande `alligator`, rien d’autre : ce nœud n’a que ses méthodes intégrées."],
				steps: [
					{
						title: "Créer un root",
						text: "`root init` demande une phrase secrète et enregistre la clé du root chiffrée dans `my-net.root` ; à côté, `my-net.root.id` contient l’ID public du root (`bq…`). Gardez la phrase secrète : il la faut pour émettre des jetons.",
					},
					{
						title: "Créer le nœud",
						text: "`node init` écrit `node.seed` (la clé secrète du nœud), `node.json` (ses réglages) et `access.datalog` (les droits des groupes). La clé d’application sépare votre réseau des autres : seuls les nœuds avec la même clé d’application peuvent se parler.",
					},
					{
						title: "Regarder node.json et le vérifier",
						text: "`mode: closed` ne laisse entrer que les pairs qui ont un jeton valide d’un des `roots`. `listen` contient les adresses sous forme de multiaddr ; 127.0.0.1 garde le nœud sur cet ordinateur. `node check` signale toutes les erreurs d’un coup.",
					},
					{
						title: "Démarrer le nœud",
						text: "Le nœud tourne jusqu’à ce que vous l’arrêtiez. En plus de son adresse réseau, il écoute sur un pipe local (sous Linux et macOS, un fichier socket) : les commandes sur le même ordinateur l’y atteignent sans jeton.",
					},
					{
						title: "Examiner le nœud en marche",
						text: "Ouvrez un deuxième terminal dans le dossier au-dessus de `first-node`. Un nœud sans méthodes propres n’offre que ses méthodes intégrées `admin.` et `node.` ; les tutoriels sur les méthodes ajoutent les vôtres.",
					},
					{
						title: "Un deuxième appareil : son ID de pair",
						text: "Le deuxième appareil est un troisième terminal dans le même dossier parent ; sur un vrai deuxième ordinateur, c’est pareil. `node whoami` crée son identité (`admin.seed`) et affiche son ID de pair.",
					},
					{
						title: "Un jeton pour le deuxième appareil",
						text: "De retour dans le terminal 2 : le root signe un jeton qui permet à ce seul pair d’appeler `admin.status` pendant sept jours. Sans `--file`, la commande cherche `root.root`.",
					},
					{
						title: "Le ticket du nœud",
						text: "Un ticket (`alg1…`) contient l’ID de pair et les adresses du nœud, pour le partager en texte ou en QR code (`--qr`). Le deuxième appareil le lit avec `ticket show`.",
					},
				],
				test: [
					{
						title: "Appeler le nœud depuis le deuxième appareil",
						text: "Par le réseau, avec l’ID de pair et l’adresse du ticket, le jeton et la clé d’application :",
					},
					{
						title: "Une méthode sans droit est refusée",
						text: "Le jeton n’autorise que `admin.status`, donc le nœud répond `403`. Son journal d’audit enregistre le refus.",
					},
				],
			},
			"methods-typescript": {
				title: "Méthodes en TypeScript",
				summary: "Écrire des méthodes et un flux en TypeScript, les faire offrir par un nœud, les appeler et les tester.",
				intro: "Les méthodes sont de simples fonctions avec un nom, un numéro et une description de leurs arguments. Un nœud démarré avec `--module` les charge depuis un fichier TypeScript ; aucune étape de build n’est nécessaire.",
				needs: ["La commande `alligator`.", "Node.js 24.12 ou plus récent et la bibliothèque TypeScript."],
				steps: [
					{
						title: "Créer un projet",
						text: "Le nœud charge votre module avec la bibliothèque de ce dossier ; il lui faut donc un `package.json` avec `type: module`.",
					},
					{ title: "Créer un root et un nœud", text: "Comme pour le premier nœud : un root et un nœud qui lui fait confiance." },
					{
						title: "Écrire les méthodes",
						text: "`echo` est un appel : une réponse par appel. `count` est une source : elle envoie des éléments, puis un résultat. Les ID 0 à 7 appartiennent au protocole. `describe` indique aux appelants les arguments et le résultat ; le nœud vérifie chaque appel avant que votre handler ne s’exécute.",
					},
					{ title: "Démarrer le nœud avec le module", text: "Le nœud offre maintenant deux méthodes à lui." },
					{ title: "Regarder les méthodes", text: "Dans un deuxième terminal, dans le même dossier. `--schema` montre aussi arguments et résultats." },
					{
						title: "Les appeler",
						text: "Les arguments sont du JSON quand c’est possible, sinon du texte. Une source affiche ses éléments ligne par ligne, puis son résultat. Les autres pairs appellent de la même façon par le réseau avec un jeton : voir le premier nœud.",
					},
				],
				test: [
					{
						title: "Les mauvais arguments sont refusés",
						text: "`42` est un nombre, pas un texte, et `count` accepte au plus 100 : le nœud répond `400` avant que le handler ne s’exécute.",
					},
					{
						title: "Un test automatique",
						text: "Le test démarre un nœud avec vos méthodes et un appelant dans un seul processus, avec des clés de test fixes, et les appelle par 127.0.0.1.",
					},
				],
			},
			"methods-go": {
				title: "Méthodes en Go",
				summary: "Un nœud en Go avec vos propres méthodes et codes d’erreur, appelé par la commande et testé avec go test.",
				intro: "En Go, votre programme est le nœud : il charge node.json et offre une liste de méthodes, chacune un handler qui reçoit un contexte et la requête.",
				needs: ["La commande `alligator`.", "Go 1.27 ou plus récent."],
				steps: [
					{ title: "Créer un projet", text: "`go get alligator.is/go` ajoute la bibliothèque (paquet `alligator`)." },
					{ title: "Créer un root et un nœud", text: "Comme pour le premier nœud : un root et un nœud qui lui fait confiance." },
					{
						title: "Écrire le programme",
						text: "`add` et `div` prennent deux entiers non signés ; grâce au schéma dans `Describe`, le nœud refuse tout le reste avant que le handler ne s’exécute. `div` renvoie sa propre erreur avec le code 1000. `RunNode` démarre le nœud depuis node.json avec vos méthodes.",
					},
					{ title: "Le lancer", text: "Le programme affiche son ID de pair et ses adresses, et tourne jusqu’à Ctrl+C." },
					{ title: "Appeler les méthodes", text: "Dans un deuxième terminal, dans le même dossier, par le pipe ou le socket local." },
					{
						title: "Les erreurs et leurs codes",
						text: "À partir de 1000, ce sont vos propres codes. 400 vient du schéma, 404 signifie que cette méthode n’existe pas.",
					},
				],
				test: [
					{
						title: "Un test automatique",
						text: "Deux nœuds dans un test, avec des clés de test fixes et sans node.json : un fournisseur avec vos méthodes et un appelant.",
					},
				],
			},
			"methods-rust": {
				title: "Méthodes en Rust",
				summary: "Un nœud en Rust sur Tokio avec vos propres méthodes et codes d’erreur, appelé par la commande et testé avec cargo test.",
				intro: "En Rust, votre programme est le nœud : la crate alligator-is (`alligator` dans le code) charge node.json et offre vos méthodes avec des handlers asynchrones.",
				needs: ["La commande `alligator`.", "Rust 1.89 ou plus récent."],
				steps: [
					{
						title: "Créer un projet",
						text: "En plus de la bibliothèque : Tokio pour le code asynchrone et Ctrl+C, et `serde_json` pour écrire le schéma en JSON.",
					},
					{ title: "Créer un root et un nœud", text: "Comme pour le premier nœud : un root et un nœud qui lui fait confiance." },
					{
						title: "Écrire le programme",
						text: "`add` et `div` prennent deux entiers non signés ; grâce au schéma dans `describe`, le nœud refuse tout le reste avant que le handler ne s’exécute. `div` renvoie sa propre erreur avec le code 1000. `run_node` démarre le nœud depuis node.json avec vos méthodes.",
					},
					{ title: "Le lancer", text: "La première compilation prend quelques minutes. Le programme affiche son ID de pair et ses adresses, et tourne jusqu’à Ctrl+C." },
					{ title: "Appeler les méthodes", text: "Dans un deuxième terminal, dans le même dossier, par le pipe ou le socket local." },
					{
						title: "Les erreurs et leurs codes",
						text: "À partir de 1000, ce sont vos propres codes. 400 vient du schéma, 404 signifie que cette méthode n’existe pas.",
					},
				],
				test: [
					{
						title: "Un test automatique",
						text: "Deux nœuds dans un test, avec des clés de test fixes et sans node.json : un fournisseur avec vos méthodes et un appelant. `main.rs` déclare déjà le module `tests`.",
					},
				],
			},
			streams: {
				title: "Flux",
				summary: "Appel, notify, source, sink et duplex : une méthode de chaque sorte, appelée depuis la ligne de commande, avec annulation, délai et crédits.",
				intro: "Chaque appel a des arguments et un résultat, et éventuellement un flux d’éléments entrant, sortant, ou les deux. Les crédits empêchent un émetteur rapide de submerger un récepteur lent ; un appel peut être annulé et a un délai.",
				needs: ["La commande `alligator`.", "Node.js 24.12 ou plus récent et la bibliothèque TypeScript."],
				steps: [
					{
						title: "Lancer l’exemple du dépôt",
						text: "Un programme avec un fournisseur et un appelant qui utilise les cinq sortes. Le même exemple existe en Go (`go run ./examples/streams` dans `go`) et en Rust (`cargo run --example streams`).",
					},
					{ title: "Créer un projet, un root et un nœud", text: "Comme pour les méthodes en TypeScript." },
					{
						title: "Écrire une méthode de chaque sorte",
						text: "`kind` dit ce qui circule : un appel (par défaut), notify (pas de réponse), source (le nœud envoie des éléments), sink (l’appelant envoie des éléments) ou duplex (les deux). `slow` a un délai : `timeoutS: 2`. Le module écrit avec `console.log`, qui s’affiche dans le terminal du nœud.",
					},
					{ title: "Démarrer le nœud", text: "" },
					{
						title: "Appel et notify",
						text: "Un notify ne reçoit pas de réponse ; sa ligne apparaît dans le terminal 1 : `log: hello without reply`.",
					},
					{ title: "Source", text: "Le nœud envoie les éléments ; la commande affiche chacun sur une ligne, puis le résultat." },
					{
						title: "Sink",
						text: "La commande envoie chaque ligne de son entrée comme élément, ici les nombres de 1 à 100, et affiche le résultat.",
					},
					{ title: "Duplex", text: "Les deux envoient : chaque texte entre, revient en majuscules, et le résultat les compte." },
					{
						title: "Annuler",
						text: "Lancez une source lente (500 ms entre les éléments) et appuyez sur Ctrl+C dans le terminal 2. La commande envoie CANCEL (499), le nœud arrête le handler ; le terminal 1 affiche `count: cancelled by the caller`.",
					},
					{
						title: "Délai",
						text: "`slow` peut prendre au plus 2 secondes. Ensuite, le nœud termine l’appel avec `504`.",
					},
					{
						title: "Crédits",
						text: "Chaque sens d’un flux commence avec 16 crédits ; le lecteur en accorde d’autres à mesure qu’il traite les éléments. Ce programme lit un élément toutes les 100 ms et montre que l’émetteur rapide attend.",
					},
				],
				test: [
					{
						title: "Cas d’erreur",
						text: "Un argument faux, un argument manquant et une méthode inconnue :",
					},
				],
			},
			invitations: {
				title: "Invitations",
				summary: "Donner des droits à un autre appareil par une invitation au lieu de copier des jetons, la confirmer par un nombre et la révoquer.",
				intro: "Une invitation (`ali1…`, aussi en QR code ou en lien `alligator://invite/…`) contient un code à usage unique. L’appareil qui l’utilise reçoit les droits des groupes choisis ; avec `--confirm`, les deux côtés affichent un nombre à comparer.",
				needs: ["La commande `alligator`.", "Node.js 24.12 ou plus récent et la bibliothèque TypeScript : le groupe a besoin d’une méthode à appeler."],
				steps: [
					{
						title: "Créer le nœud A",
						text: "Le nœud A n’a pas besoin de votre root : il crée son propre root d’invitation pour les jetons qu’il donne.",
					},
					{
						title: "Activer les invitations",
						text: "Modifiez `node-a/node.json` : `invite.groups` liste les groupes qu’une invitation peut donner. L’invitation contient l’adresse d’écoute ; `announce` n’est utile que si d’autres joignent le nœud par une autre adresse. Sur un nœud en marche : `alligator node config set invite.groups='[\"friends\"]'`, puis redémarrez-le.",
					},
					{
						title: "Une méthode et le droit du groupe",
						text: "Les groupes reçoivent leurs droits dans `access.datalog` : les membres de `friends` peuvent appeler `echo`.",
					},
					{ title: "Démarrer le nœud A", text: "" },
					{
						title: "Créer une invitation",
						text: "Dans un deuxième terminal, dans `node-a`. `--confirm` vous laisse vérifier chaque utilisation, `--net` met la clé d’application dans l’invitation. Elle peut être utilisée une fois dans les 24 heures ; le code n’existe que dans ce texte.",
					},
					{ title: "Attendre l’utilisation", text: "`invite confirm` affiche chaque utilisation qui attend votre réponse." },
					{
						title: "L’accepter sur l’autre appareil",
						text: "Dans un troisième terminal : `node init --invite` crée le nœud B avec la clé d’application de l’invitation et l’utilise. Il affiche un nombre de comparaison.",
					},
					{
						title: "Comparer les nombres",
						text: "Le terminal 2 affiche le même nombre. S’il correspond, répondez `y`. Le nœud B détient maintenant un jeton pour le groupe `friends` dans `node-b/held/` ; les programmes du nœud B l’utilisent quand ils appellent le nœud A.",
					},
					{
						title: "Vos propres appareils",
						text: "`--device` invite un de vos appareils : les deux nœuds échangent leurs roots d’invitation et peuvent appeler les groupes l’un de l’autre.",
					},
				],
				test: [
					{ title: "Lister les invitations", text: "Appuyez sur Ctrl+C dans le terminal 2 pour terminer `invite confirm`. La liste montre qui a utilisé l’invitation." },
					{ title: "Appeler le nœud A en tant que nœud B", text: "Dans le terminal 3 : `--as node-b` appelle avec l’identité du nœud B et le jeton de `node-b/held/`. L’ID de pair du nœud A est celui qui suit `from` plus haut." },
					{ title: "La révoquer", text: "Le jeton du nœud B cesse de fonctionner immédiatement : le même appel depuis le terminal 3 échoue désormais." },
				],
			},
			"load-balancing": {
				title: "Répartition de charge",
				summary: "Trois nœuds offrent la même méthode ; les appels vont à celui qui a le plus de place, à un groupe ou à une zone.",
				intro: "Les nœuds peuvent annoncer leur charge. Un appel réparti choisit un fournisseur selon la charge et selon ce dont l’appel a besoin (must, should, important), et peut être limité à des groupes et à des zones comme `zone:ch`.",
				needs: ["La commande `alligator`.", "Node.js 24.12 ou plus récent et la bibliothèque TypeScript."],
				steps: [
					{ title: "Créer un projet et un root", text: "" },
					{ title: "Créer trois nœuds", text: "Même root, même clé d’application, un dossier et un port chacun." },
					{
						title: "Activer les rapports de charge",
						text: "Ajoutez `\"load\": true` dans `a/node.json`, `b/node.json` et `c/node.json`. Sans cela, un nœud n’annonce rien.",
					},
					{ title: "Écrire la méthode", text: "La même méthode sur chaque nœud ; elle répond avec le nom du dossier de son nœud." },
					{ title: "Démarrer les trois nœuds", text: "Un terminal chacun, tous dans le dossier `lb`." },
					{
						title: "Voir le classement",
						text: "Dans un quatrième terminal. `--candidates` montre dans quel ordre les nœuds seraient choisis, et pourquoi : coût, part libre, appels ouverts, CPU, RAM, bande passante, groupes. Les ID de pair sont raccourcis à leurs six premiers et six derniers caractères ; les appels ouverts ne comptent que les appels de l’application en cours, pas cette requête.",
					},
					{
						title: "Répartir les appels",
						text: "`cost` (par défaut) choisit selon la charge, `roundRobin` à tour de rôle, `key` envoie la même clé au même nœud.",
					},
					{
						title: "Dire ce dont l’appel a besoin",
						text: "`must` écarte des nœuds, `should` les classe, `important` pondère ce qui compte. Ici aucun nœud n’a de GPU, donc l’appel est refusé.",
					},
					{
						title: "Limiter le choix à une zone",
						text: "Une zone est un groupe que le nœud prouve avec un jeton du root. Prenez l’ID de pair de chaque nœud dans `node status`, émettez les jetons et déposez-les dans les nœuds ; ensuite `--group` limite le choix.",
					},
				],
				test: [
					{
						title: "Un nœud tombe",
						text: "Appuyez sur Ctrl+C dans le terminal 1 (nœud a) : les appels vont à b et c.",
					},
				],
			},
			browser: {
				title: "Dans le navigateur via WebSocket",
				summary: "Une page web statique se connecte à un nœud et appelle ses méthodes, flux compris.",
				intro: "La bibliothèque TypeScript fonctionne aussi dans les navigateurs. Une page se connecte via WebSocket avec un ticket et un jeton ; elle ne détient aucune clé de root. Un nœud derrière https a besoin de `/tls/ws` ou d’un reverse proxy avec TLS.",
				needs: ["La commande `alligator`.", "Node.js 24.12 ou plus récent, git, Python (ou un autre serveur web statique) et un navigateur."],
				steps: [
					{
						title: "Construire la bibliothèque et la page",
						text: "La bibliothèque devient du JavaScript simple sans bundler ; la page est l’exemple du dépôt.",
					},
					{
						title: "Créer le nœud",
						text: "Dans son propre dossier, pour que le serveur web ne serve jamais `node.seed` ni le root. `/ws` est l’adresse WebSocket.",
					},
					{
						title: "Autoriser l’origine de la page",
						text: "Ajoutez `ws.origins` dans `node/node.json` ; sans cela, le nœud refuse tout navigateur.",
					},
					{ title: "Démarrer le nœud", text: "" },
					{ title: "Servir la page", text: "Dans un deuxième terminal. Seulement sur 127.0.0.1." },
					{ title: "Créer un ticket", text: "Dans un troisième terminal, avec l’adresse WebSocket seulement." },
					{
						title: "Un jeton pour la page",
						text: "Ouvrez exactement `http://localhost:8080/` (`127.0.0.1` serait une autre origine). Collez le ticket ; la page affiche son propre ID de pair. Émettez un jeton pour lui, collez-le (`alt1…`) et appuyez sur Connect. Ne rechargez pas la page : son identité jetable changerait et le jeton ne conviendrait plus.",
					},
				],
				test: [
					{ title: "Appeler echo", text: "La page liste les méthodes du nœud. Choisissez `echo`, saisissez `[\"hello\"]` et appuyez sur Call." },
					{ title: "Lire un flux et l’annuler", text: "Choisissez `count`, saisissez `[20]`, appuyez sur Call, puis sur Cancel." },
				],
			},
		},
	},
	footer: {
		licenses: "Licences",
		code: "Code : au choix {mit} ou {apache} (MIT OR Apache-2.0).",
		texts: "Spécification, documentation et textes de ce site : {cc}, contributeurs d’Alligator.",
		name: "Le nom « Alligator » n’est pas sous licence.",
		contactTitle: "Contact :",
		contact: "{repo} ; pour les questions et les erreurs, les {issues}.",
		repo: "alligator-is/alligator sur GitHub",
		issues: "issues",
	},
	notFound: { title: "Introuvable", text: "Cette page n’existe pas. Aller à la {home}.", home: "page d’accueil" },
}
