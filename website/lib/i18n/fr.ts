import type { Dict } from "./en"

export const fr: Dict = {
	nav: { start: "Premiers pas", spec: "Spécification", api: "API", examples: "Tutoriels", app: "App", downloads: "Téléchargements", main: "Menu principal", language: "Langue", repo: "Code source sur GitHub" },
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
		description: "Premiers pas avec Alligator : l’installer, créer un projet et un service en TypeScript, Go ou Rust, le démarrer, l’appeler, ajouter votre propre méthode et la tester.",
		lead: "Votre premier service en quelques minutes : le créer, le démarrer, l’appeler et y ajouter votre propre méthode. Vous choisissez le langage : TypeScript, Go ou Rust.",
		words: [
			"Un **service** est un programme qui propose des méthodes que d’autres peuvent appeler.",
			"Un **réseau** regroupe tous les services et appareils qui peuvent se parler. Pour le développement, il y a le réseau `dev`, qui ne fonctionne que sur votre ordinateur.",
			"Le **root** est la clé maîtresse d’un réseau. Il décide qui peut appeler quoi.",
		],
		installTitle: "1. Installer Alligator",
		installText: "Il vous faut la commande {cmd}. Avec la première version, elle sera disponible sous {downloads} ; avec Rust, cela fonctionne aussi ainsi :",
		notYet: "Rien n’est encore publié. D’ici là, vous installez la commande depuis le dépôt ; il faut Rust, et cela prend quelques minutes :",
		tools: "Il vous faut aussi l’outil de votre langage : Node.js 24.12, Go 1.27 ou Rust 1.89, ou plus récent. S’il manque, la commande vous dit où le trouver.",
		projectTitle: "2. Créer un projet",
		projectText: "Un projet est un dossier pour tous vos services. La commande le crée et demande une phrase secrète :",
		projectRoot: "La phrase secrète protège le root de votre réseau `dev`. Il ne se trouve pas dans le projet, mais dans le dossier `.alligator` de votre dossier utilisateur ; il n’arrive donc jamais dans Git.",
		serviceTitle: "3. Créer un service",
		serviceText: "Notre service s’appelle `greeter`. Choisissez votre langage :",
		language: "Langage de programmation",
		tsNotYet: "Jusqu’à la première version, TypeScript prend la bibliothèque dans le dépôt. Clonez-la et compilez-la une fois, puis indiquez le dossier du clone avec `--lib` lors de la création :",
		codeText: "Le service sait déjà faire deux choses : `greeter.hello` donne une réponse, `greeter.count` envoie plusieurs nombres l’un après l’autre (un flux). Les deux sont dans un seul fichier :",
		treeText: "Votre code et les réglages sont séparés. Ainsi, le même code pourra plus tard tourner dans un autre réseau, par exemple sur votre serveur :",
		files: "Dossiers",
		runTitle: "4. Démarrer",
		runText: "Cette commande compile et démarre tous les services du projet. Elle continue jusqu’à ce que vous appuyiez sur Ctrl+C :",
		output: "Sortie",
		runKey: "Au premier démarrage, le service crée sa propre clé (`node.seed`). Son identifiant de pair, c’est-à-dire son nom dans le réseau, en découle. La clé est secrète ; le `.gitignore` du projet la tient hors de Git. La première compilation avec Rust prend quelques minutes, ensuite c’est rapide.",
		callTitle: "5. Appeler",
		callText: "Ouvrez un second terminal dans le dossier `my-stack`. `--node` indique de quel service il s’agit :",
		connectText: "Inutile de taper `--node` à chaque fois : `node connect` retient le service pour ce dossier, dans le fichier `admin.target.json`. Il n’y en a toujours qu’un ; pour un autre service, indiquez encore `--node` ou connectez-vous de nouveau.",
		wrongText: "Si un argument ne convient pas, le service refuse l’appel avant que votre code ne s’exécute. Ici, `x` n’est pas un nombre :",
		appTitle: "Ou avec l’application de bureau",
		appSteps: [
			"Dans l’espace de travail « Nœuds », cliquez sur « Connecter un appareil ».",
			"Sous « Ou un nœud sur cet ordinateur (node.json) », choisissez le fichier `networks/dev/greeter/node.json` et cliquez sur « Connecter ».",
			"Sélectionnez le nœud dans la liste, cliquez sur `greeter.hello` sous « Méthodes », saisissez un nom et cliquez sur « Essayer ».",
		],
		addTitle: "6. Ajouter votre propre méthode",
		addText: "Insérez cette entrée à la fin de la liste, après `greeter.count` :",
		addSaved: "Il suffit d’enregistrer : `alligator dev` recompile le service et le redémarre. S’il ne compile pas, vous voyez l’erreur et la version précédente continue de tourner.",
		idText: "Chaque méthode a un nom et un numéro (`id`). Seul le numéro, court, passe sur la ligne, ce qui économise des données. Les deux ne peuvent apparaître qu’une fois dans un service, et vos numéros commencent à 8 ; 0 à 7 sont réservés à Alligator, par exemple pour présenter des droits et pour les invitations. Ne donnez jamais un ancien numéro à une autre méthode. Dans un autre service, vous pouvez réutiliser les mêmes numéros.",
		testTitle: "7. Tester",
		testText: "Le service est livré avec des tests. Ils le démarrent avec des clés de test dans le même processus et appellent ses méthodes, sans réseau :",
		nextTitle: "Et ensuite ?",
		next: {
			"several-services": "laisser un service en appeler un autre.",
			docker: "construire le service sous forme de conteneur et l’exploiter sur un serveur.",
			kubernetes: "plusieurs instances derrière une seule adresse.",
			invitations: "autoriser quelqu’un d’autre à appeler votre service.",
			"load-balancing": "répartir les appels sur plusieurs nœuds.",
		},
		streams: "Un exemple avec les cinq types de méthodes, y compris des flux dans les deux sens : {ts}, {go}, {rust}.",
		apiRef: "Référence de l’API",
	},
	examples: {
		title: "Tutoriels",
		description: "Tutoriels pas à pas pour Alligator : premier nœud, méthodes en TypeScript, Go et Rust, flux, invitations, plusieurs services, Docker, Kubernetes, répartition de charge, navigateur.",
		lead: "Des tutoriels pas à pas : ce qu’il faut installer, quels fichiers écrire, comment démarrer et comment vérifier que tout fonctionne. Chaque étape a été exécutée avec le code actuel ; sur votre ordinateur, les ID de pair, tickets et jetons seront différents.",
		all: "Tous les tutoriels",
		need: "Ce qu’il vous faut",
		needs: {
			cli: "La commande `alligator`. Avant la première version, compilez-la depuis le dépôt (il faut Rust ; cela prend plusieurs minutes) :",
			ts: "Node.js 24.12 ou plus récent. Avant la première version, `alligator new service --lang ts` prend la bibliothèque dans le dépôt : clonez-le une fois, compilez-la (`npm run build`, de nouveau après chaque `git pull`) et indiquez le dossier du clone avec `--lib`, par exemple `--lib /path/to/alligator` :",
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
				intro: "Les méthodes sont de simples fonctions avec un nom, un numéro et une description de leurs arguments. `alligator new service` écrit un programme qui démarre un nœud avec vos méthodes ; Node.js exécute les fichiers TypeScript tels quels, aucune étape de build n’est nécessaire.",
				needs: ["La commande `alligator`.", "Node.js 24.12 ou plus récent et la bibliothèque TypeScript."],
				steps: [
					{
						title: "Créer un service",
						text: "Le dossier `my-node` contient maintenant le programme (`main.ts`), ses méthodes (`methods.ts`), un test et, dans `node/`, les réglages du nœud : port et droits.",
					},
					{
						title: "Écrire les méthodes",
						text: "Remplacez le contenu de `methods.ts`. `echo` est un appel : une réponse par appel. `count` est une source : elle envoie des éléments, puis un résultat. Les ID 0 à 7 appartiennent au protocole. `describe` indique aux appelants les arguments et le résultat ; le nœud vérifie chaque appel avant que votre handler ne s’exécute.",
					},
					{
						title: "Démarrer le service",
						text: "`alligator dev` récupère les paquets, démarre le service et le redémarre après chaque modification. Le nœud offre maintenant deux méthodes à lui.",
					},
					{
						title: "Regarder les méthodes",
						text: "Dans un deuxième terminal, dans le même dossier. `node connect` retient le nœud pour ce dossier. `--schema` montre aussi arguments et résultats.",
					},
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
						text: "Remplacez aussi le contenu de `methods.test.ts`. Le test démarre un nœud avec vos méthodes et un appelant dans un seul processus, avec des clés de test fixes, et les appelle par 127.0.0.1.",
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
					{ title: "Créer un service", text: "Comme pour les méthodes en TypeScript." },
					{
						title: "Écrire une méthode de chaque sorte",
						text: "Remplacez le contenu de `methods.ts` ; le test dans `methods.test.ts` concerne les anciennes méthodes, supprimez-le. `kind` dit ce qui circule : un appel (par défaut), notify (pas de réponse), source (le nœud envoie des éléments), sink (l’appelant envoie des éléments) ou duplex (les deux). `slow` a un délai : `timeoutS: 2`. Ce qu’une méthode écrit avec `console.log` s’affiche dans le terminal du service.",
					},
					{ title: "Démarrer le service", text: "`alligator run` le démarre une fois, sans surveiller les modifications." },
					{
						title: "Appel et notify",
						text: "Dans un deuxième terminal. Un notify ne reçoit pas de réponse ; sa ligne apparaît dans le terminal 1 : `log: hello without reply`.",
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
				needs: ["La commande `alligator`.", "Le projet `my-stack` de « Premiers pas » avec le service `greeter`, dans l’un des trois langages."],
				steps: [
					{
						title: "Voir ce qui est préparé",
						text: "`alligator new service` a déjà écrit les deux : une invitation peut donner le groupe `users`, et les membres de `users` peuvent appeler toute méthode qui commence par `greeter.`. Au début, personne n’est dans le groupe. Le service n’a pas besoin de votre root pour cela : il crée le sien pour les jetons qu’il donne.",
					},
					{ title: "Démarrer le service", text: "`alligator run` compile le service et le démarre une fois ; `alligator dev` convient aussi." },
					{
						title: "Créer une invitation",
						text: "Dans un deuxième terminal. `node connect` retient le service, les commandes suivantes n’ont donc pas besoin de `--node`. `--confirm` vous laisse vérifier chaque utilisation, `--net` met la clé d’application dans l’invitation. Elle peut être utilisée une fois dans les 24 heures ; le code n’existe que dans ce texte.",
					},
					{ title: "Attendre l’utilisation", text: "`invite confirm` affiche chaque utilisation qui attend votre réponse." },
					{
						title: "L’accepter sur l’autre appareil",
						text: "Dans un troisième terminal, dans le dossier au-dessus de `my-stack`. Sur un vrai deuxième ordinateur, c’est pareil, dès que le service écoute sur une adresse joignable par celui-ci au lieu de 127.0.0.1. `node init --invite` crée un nœud avec la clé d’application de l’invitation et l’utilise. Il affiche un nombre de comparaison. Sans `--listen`, ce nœud ne fait qu’appeler les autres et n’est pas joignable lui-même.",
					},
					{
						title: "Comparer les nombres",
						text: "Le terminal 2 affiche le même nombre. S’il correspond, répondez `y`. L’ordinateur portable détient maintenant un jeton pour le groupe `users` dans `laptop/held/` ; les programmes avec ce nœud l’utilisent quand ils appellent le service.",
					},
					{
						title: "Vos propres appareils",
						text: "Appuyez sur Ctrl+C dans le terminal 2 pour terminer `invite confirm`. `--device` invite un de vos appareils : les deux nœuds échangent leurs roots d’invitation et peuvent appeler les groupes l’un de l’autre. Celui-ci reçoit donc une adresse avec `--listen`.",
					},
					{
						title: "Derrière un routeur : un relais",
						text: "Si l’autre appareil n’atteint pas votre service parce qu’il est derrière un routeur, un relais aide : un nœud sur un ordinateur avec une adresse publique, par lequel les deux se connectent. `serve` l’active. Avec `guests`, les appareils sans droit auprès du relais peuvent aussi se connecter brièvement ; l’invitation leur suffit alors. Chaque connexion de ce type se termine après 3 minutes ou 256 Kio, et le relais transporte alors aussi le trafic d’inconnus. Sans `guests`, chaque appareil a besoin d’un jeton auprès du relais, sinon l’acceptation indique que le relais ne laisse pas passer d’invités.",
					},
					{
						title: "Inscrire le service",
						text: "Le service a besoin d’un droit auprès du relais, d’où le jeton ; `tokens put` le place dans son dossier `held/`. Après un redémarrage, il garde une connexion au relais. Après l’acceptation, les deux côtés cherchent un chemin direct et n’ont alors plus besoin du relais. Cela ne réussit pas derrière tous les routeurs : si un appareil doit travailler durablement par le relais, donnez-lui aussi un jeton, avec `--right node.relay.connect`.",
					},
					{
						title: "Inviter par le relais",
						text: "Les nouvelles invitations contiennent maintenant l’adresse du relais. N’utilisez pas `--net` ni `--device` ici : une invitation a au plus 300 caractères, et avec la clé d’application il ne reste plus de place pour cette adresse dans le profil `pq`. L’autre appareil reçoit donc la clé d’application avec `node init` et accepte ensuite.",
					},
				],
				test: [
					{ title: "Lister les invitations", text: "La liste montre qui a utilisé quelle invitation." },
					{
						title: "Appeler le service depuis l’ordinateur portable",
						text: "Dans le terminal 3 : `--as laptop` appelle avec l’identité de l’ordinateur portable et le jeton de `laptop/held/`. L’ID de pair du service est celui qui suit `from` plus haut.",
					},
					{
						title: "La révoquer",
						text: "Le jeton de l’ordinateur portable cesse de fonctionner immédiatement : le même appel depuis le terminal 3 échoue désormais.",
					},
				],
			},
			"several-services": {
				title: "Plusieurs services dans un projet",
				summary: "Laisser un service en appeler un autre : l’autoriser avec une commande, l’appeler par son nom, retirer l’autorisation.",
				intro: "Les services d’un projet ne peuvent pas s’appeler sans autorisation. Vous autorisez chaque paire avec une commande. Si quelqu’un s’introduit dans un service, il n’atteint ainsi que les services que celui-ci pouvait appeler. Ici, un nouveau service `guests` interroge le `greeter` de « Premiers pas ».",
				needs: [
					"La commande `alligator` et le projet `my-stack` de « Premiers pas » avec le service `greeter`, dans n’importe quel langage.",
					"Node.js 24.12 ou plus récent pour le nouveau service. Le code pour Go et Rust se trouve à l’étape 6.",
					"Avant la première version, TypeScript a besoin de la bibliothèque du dépôt : ajoutez `--lib` et le dossier du clone à l’étape 1.",
				],
				steps: [
					{
						title: "Créer le deuxième service",
						text: "`guests` reçoit son propre dossier, son propre port et ses propres réglages.",
					},
					{
						title: "Autoriser l’appel",
						text: "D’abord le service qui appelle, puis celui qui est appelé. La commande demande la phrase secrète du réseau `dev`. `guests` reçoit un jeton pour toutes les méthodes qui commencent par `greeter.`, et pour rien d’autre.",
					},
					{
						title: "Ce qui a changé",
						text: "`greeter` figure maintenant sous `peers` dans les réglages de `guests`, avec son identifiant de pair et son adresse réunis en un seul texte. Dans votre code, le nom suffit donc. Le jeton se trouve dans le dossier `held` ; il n’arrive jamais dans Git.",
					},
					{
						title: "Appeler l’autre service",
						text: "`namedPeer` donne l’identifiant de pair qui correspond au nom. `nodeCall` se connecte si nécessaire et appelle la méthode. Les deux ont besoin du nœud en cours d’exécution ; `main.ts` le transmet avec `setNode`.",
					},
					{
						title: "Démarrer les deux",
						text: "Si `alligator dev` tourne encore, arrêtez-le d’abord avec Ctrl+C pour qu’il trouve le nouveau service.",
					},
					{
						title: "La même chose en Go ou en Rust",
						text: "Si vous avez créé `guests` avec `--lang go` ou `--lang rust`, voici le code à la place de l’étape 4.",
					},
					{
						title: "Renouveler le jeton",
						text: "Un jeton est valable 90 jours au plus. La même commande le remplace par un nouveau. Redémarrez ensuite `guests` : un service lit ses jetons au démarrage. Sans jeton valable, un appel se termine après environ dix secondes avec le code 502.",
					},
					{
						title: "Voir qui peut appeler qui",
						text: "Pour chaque réseau, la liste montre chaque autorisation et sa durée ; à partir de 14 jours avant la fin, elle compte les jours. En dessous figurent les droits des groupes. On entre dans le groupe `users` par une invitation. Aucun service n’a besoin de tourner pour cela.",
					},
					{
						title: "Sur des serveurs",
						text: "Dans un réseau pour serveurs, chaque service crée sa clé sur place ; votre ordinateur ne la connaît donc pas. Démarrez les deux services sur leurs serveurs ; chacun affiche son identifiant de pair. Inscrivez-le une fois, pour `greeter` avec l’adresse de son serveur. Après `allow`, copiez `node.json` et le dossier `held` de `networks/prod/guests` sur le serveur de `guests` et redémarrez-le. Nous avons essayé cette étape avec les deux services sur un seul ordinateur, pas avec deux serveurs.",
					},
				],
				test: [
					{
						title: "Appeler",
						text: "Dans un second terminal, dans le dossier `my-stack` : `guests` interroge `greeter` et ajoute ses propres mots.",
					},
					{
						title: "Tout le reste demeure interdit",
						text: "`--as` appelle avec la clé et les jetons d’un service. `guests` peut appeler les méthodes de `greeter`, mais pas son administration. L’identifiant de pair est celui de `greeter`, affiché par `alligator dev`.",
					},
					{
						title: "Pas dans l’autre sens",
						text: "`greeter` n’a pas reçu le droit d’appeler `guests`. L’identifiant de pair est ici celui de `guests`.",
					},
					{
						title: "Retirer l’autorisation",
						text: "`deny` révoque tous les jetons que cette autorisation a eus, même renouvelés ou copiés, et retire le nom des réglages de `guests`. La méthode `guests.welcome` échoue maintenant : d’abord avec 403, puis avec 500 dès que `alligator dev` a redémarré `guests`, car il ne connaît plus le nom. Ce n’est pas une interdiction définitive : les droits venant d’autres jetons et d’invitations restent. `alligator allow guests greeter` l’autorise de nouveau. Pour des services sur des serveurs, `deny` indique quels fichiers copier et où ; d’ici là, les anciens jetons y restent valables.",
					},
				],
			},
			docker: {
				title: "Un service dans Docker",
				summary: "Construire un service sous forme de conteneur, le démarrer et autoriser un autre ordinateur à l’appeler.",
				intro: "Pour fonctionner, un service a besoin de deux choses : son programme et le dossier de ses réglages. Le programme va dans une image Docker, le dossier est monté de l’extérieur. Ainsi, aucune clé ne se trouve dans l’image, et vous pouvez utiliser la même image dans chaque réseau.",
				needs: [
					"La commande `alligator` et Docker.",
					"Le projet `my-stack` de « Premiers pas » avec le service `greeter`, démarré au moins une fois avec `alligator dev`. Cela crée le fichier des versions exactes des paquets, dont le Dockerfile a besoin.",
					"Avant la première version, cela ne fonctionne qu’avec Go et Rust, créés sans `--lib`. TypeScript a besoin pour cela du paquet sur npm.",
				],
				steps: [
					{
						title: "Créer un réseau pour le serveur",
						text: "Le réseau `dev` ne sert que sur votre ordinateur. Pour l’exploitation réelle, vous en créez un autre, avec son propre root et sa propre phrase secrète. Votre service y reçoit aussitôt ses réglages ; il y écoute sur toutes les adresses, et non plus seulement sur 127.0.0.1.",
					},
					{
						title: "Construire l’image",
						text: "`alligator new service` a déjà écrit le `Dockerfile`. Il compile dans un premier conteneur et ne met que le programme terminé dans l’image. Votre serveur n’a donc besoin ni de Go ni de Rust.",
					},
					{
						title: "Démarrer le conteneur",
						text: "`-v` monte le dossier des réglages sous `/node`. Au premier démarrage, le service y crée sa clé. Conservez ce dossier : sans lui, le service aurait un nouvel identifiant de pair au prochain démarrage. Sous Linux, l’utilisateur 1000 doit pouvoir y écrire ; si votre numéro d’utilisateur est différent, lancez d’abord `sudo chown -R 1000 networks/prod/greeter`.",
					},
					{
						title: "Donner une identité à l’autre ordinateur",
						text: "Personne ne peut encore appeler le service. L’appelant montre d’abord qui il est. Nous jouons ici son rôle dans un second terminal, dans un dossier hors du projet.",
					},
					{
						title: "Lui donner un droit",
						text: "Ce token autorise exactement cet appelant à utiliser toutes les méthodes qui commencent par `greeter.`, et rien d’autre. Il est valable 90 jours au plus. Il est signé avec le root du réseau `prod` ; la commande demande sa phrase secrète.",
					},
					{
						title: "Se connecter",
						text: "Copiez `greeter.token` dans le dossier de l’appelant. L’identifiant de pair figure dans la sortie du conteneur. `node connect` retient les deux ; ensuite, le nom de la méthode suffit.",
					},
					{
						title: "Avec Docker Compose",
						text: "Au lieu de longues commandes, vous décrivez tout dans un fichier à côté de `project.json`. D’autres services s’y ajoutent simplement, chacun avec son port et son dossier.",
					},
					{
						title: "Sur le vrai serveur",
						text: "Vous y apportez l’image (par exemple par un registre) et le dossier `networks/prod/greeter`. Ouvrez le port 4100 dans le pare-feu et connectez-vous à l’adresse du serveur au lieu de 127.0.0.1. Le root reste chez vous.",
					},
				],
				test: [
					{
						title: "Appeler",
						text: "La méthode autorisée répond, le service refuse toutes les autres.",
					},
					{
						title: "Redémarrer",
						text: "L’identifiant de pair reste le même, car la clé est dans le dossier.",
					},
					{
						title: "Arrêter",
						text: "Le service ferme ses connexions et disparaît en moins d’une seconde.",
					},
				],
			},
			kubernetes: {
				title: "Plusieurs instances dans Kubernetes",
				summary: "Exploiter un service en plusieurs exemplaires derrière une seule adresse et l’adapter automatiquement à la charge.",
				intro: "Toutes les instances partagent une seule clé. De l’extérieur, elles forment donc un seul nœud avec un identifiant de pair et une adresse, et Kubernetes peut démarrer et arrêter des instances comme il veut. Cela convient aux services qui ne stockent rien eux-mêmes, par exemple pour convertir ou calculer.",
				needs: [
					"Le tutoriel « Un service dans Docker » : le réseau `prod`, la clé dans `networks/prod/greeter` et le token de l’appelant.",
					"Un cluster Kubernetes de version 1.30 ou plus récente et `kubectl`. Pour essayer, le cluster de Docker Desktop suffit.",
				],
				steps: [
					{
						title: "Augmenter les limites par IP",
						text: "Un nœud limite ce qui vient d’une même adresse IP. Derrière Kubernetes, il voit souvent tous les appelants sous la même adresse et fermerait la porte après quelques appels. Ajoutez donc `limits` ; ces valeurs sont un point de départ, adaptez-les à votre charge.",
					},
					{
						title: "Construire l’image",
						text: "Un vrai cluster prend l’image dans un registre : donnez-lui alors un nom comme `registry.example.com/greeter:1`, envoyez-la avec `docker push` et indiquez ce nom dans `greeter.yaml`.",
					},
					{
						title: "Déposer les réglages et la clé",
						text: "Le secret contient `node.json`, `access.datalog` et `node.seed`. Si vous modifiez un fichier plus tard, recréez-le et redémarrez les instances avec `kubectl rollout restart deployment/greeter`.",
					},
					{
						title: "Écrire la description",
						text: "Deux instances, précédées d’un répartiteur de charge. Le petit conteneur qui s’exécute d’abord copie les réglages, car le nœud écrit dans son dossier et un secret est en lecture seule. `preStop` attend huit secondes avant l’arrêt pour qu’aucun appel ne se perde.",
					},
					{
						title: "Démarrer",
						text: "L’adresse pour vos appelants figure sous `EXTERNAL-IP`. Dans Docker Desktop, prenez 127.0.0.1.",
					},
					{
						title: "Adapter automatiquement",
						text: "Kubernetes démarre d’autres instances quand le processeur dépasse 70 % en moyenne, ici dix au plus. Votre cluster a besoin pour cela du Metrics Server. Nous avons seulement fait vérifier ce fichier par le cluster, sans l’essayer sous charge.",
					},
					{
						title: "Déployer une nouvelle version",
						text: "Kubernetes remplace les instances l’une après l’autre, et le service reste joignable.",
					},
					{
						title: "Une clé propre à chaque instance",
						text: "Si les instances doivent s’appeler entre elles ou garder leurs propres données, prenez ce StatefulSet à la place de `greeter.yaml`. Chaque instance crée sa propre clé au premier démarrage et la garde dans son volume. `dht` active la DHT, un carnet d’adresses commun aux instances : elles se trouvent ainsi par l’identifiant de pair, même si leur IP change. Le nom `greeter-peers` leur donne leurs premiers contacts.",
					},
					{
						title: "Démarrer les instances",
						text: "Ne mettez pas `node.seed` dans ce secret, sinon toutes auraient la même clé. Pour savoir si une instance est prête, ne contrôlez que le port, pas la DHT, et gardez `publishNotReadyAddresses: true` et `podManagementPolicy: Parallel` : sinon les instances s’attendent mutuellement au premier démarrage, dans le pire des cas pour toujours. Avec un token pour `admin.`, `alligator node dht lookup <peer-id>` montre l’adresse que donne la DHT.",
					},
					{
						title: "Bon à savoir",
						text: "Une connexion reste sur son instance ; seule la suivante est répartie. Les invitations et les modifications par `alligator node …` ne valent que dans l’instance qui les reçoit : utilisez ici des tokens du root et modifiez les fichiers. Si chaque instance a besoin de ses propres données, prenez le StatefulSet ci-dessus ; chacune a alors sa propre clé et son propre identifiant de pair. C’est aussi le cas si votre service appelle lui-même d’autres nœuds : deux appelants avec la même clé s’y évincent mutuellement, et des appels échouent.",
					},
				],
				test: [
					{
						title: "Appeler",
						text: "Avec le token du tutoriel Docker. L’identifiant de pair est le même que là-bas.",
					},
					{
						title: "Adapter à la main",
						text: "Les quatre instances répondent à la même adresse. Si l’adaptation automatique est active, elle modifie ensuite de nouveau leur nombre.",
					},
					{
						title: "Nettoyer",
						text: "Cela supprime les instances, l’adresse et le secret. La clé dans `networks/prod/greeter` reste.",
					},
					{
						title: "Nettoyer le StatefulSet",
						text: "Utile seulement si vous l’avez démarré. Les volumes se suppriment à part, et les clés des instances disparaissent avec eux.",
					},
				],
			},
			"load-balancing": {
				title: "Répartition de charge",
				summary: "Trois nœuds offrent la même méthode ; les appels vont à celui qui a le plus de place, à un groupe ou à une zone.",
				intro: "Les nœuds peuvent annoncer leur charge. Un appel réparti choisit un fournisseur selon la charge et selon ce dont l’appel a besoin (must, should, important), et peut être limité à des groupes et à des zones comme `zone:ch`.",
				needs: ["La commande `alligator`.", "Node.js 24.12 ou plus récent et la bibliothèque TypeScript."],
				steps: [
					{
						title: "Créer un service et un root",
						text: "Le programme écrit par `alligator new service` démarre un nœud. Ici, il tourne trois fois, chaque fois avec d’autres réglages ; le dossier préparé `node` reste inutilisé.",
					},
					{ title: "Créer trois nœuds", text: "Même root, même clé d’application, un dossier et un port chacun." },
					{
						title: "Activer les rapports de charge",
						text: "Ajoutez `\"load\": true` dans `a/node.json`, `b/node.json` et `c/node.json`. Sans cela, un nœud n’annonce rien.",
					},
					{
						title: "Écrire la méthode",
						text: "Remplacez le contenu de `methods.ts`. La méthode est la même sur chaque nœud ; elle répond avec le nom du dossier de son nœud.",
					},
					{
						title: "Démarrer les trois nœuds",
						text: "Un terminal chacun, tous dans le dossier `lb`. `alligator run` démarre un service avec l’unique dossier qui contient ses réglages. Pour plusieurs nœuds, démarrez le programme vous-même et donnez-lui le chemin de chaque `node.json`.",
					},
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
						text: "Un service dans son propre dossier, pour que le serveur web ne serve jamais `node.seed` ni le root. Les méthodes viennent de l’exemple du dépôt.",
					},
					{
						title: "Indiquer le root, les adresses et l’origine",
						text: "Dans `web-node/node/node.json` : `roots` reçoit l’ID que `root init` vient d’afficher. `listen` reçoit deux adresses, celle avec `/ws` est pour les navigateurs. `ws.origins` autorise la page ; sans cela, le nœud refuse tout navigateur.",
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
