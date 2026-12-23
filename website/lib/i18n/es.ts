import type { Dict } from "./en"

export const es: Dict = {
	nav: { start: "Primeros pasos", spec: "Especificación", api: "API", examples: "Ejemplos", app: "App", downloads: "Descargas", main: "Menú principal", language: "Idioma", repo: "Código fuente en GitHub" },
	skip: "Ir al contenido",
	preview: "Vista previa: este sitio aún no está publicado.",
	code: { copy: "Copiar", copied: "Copiado" },
	home: {
		title: "Alligator – RPC peer-to-peer seguro",
		description:
			"Alligator v2: RPC peer-to-peer seguro. Los nodos ofrecen métodos, los tokens Biscuit deciden quién puede llamar a qué; Noise y ML-KEM; nativo en TypeScript, Go y Rust.",
		kicker: "Alligator v2 · borrador {version}",
		h1: "RPC peer-to-peer seguro",
		lead: "Los nodos ofrecen métodos y los tokens Biscuit deciden quién puede llamar a qué. Las conexiones se cifran con Noise y, por defecto, también con ML-KEM, resistente a los ordenadores cuánticos. Nativo en TypeScript, Go y Rust, sin FFI, con el comando {cmd} y una aplicación de escritorio.",
		start: "Empezar",
		readSpec: "Leer la especificación",
		pagesLabel: "Páginas",
		pages: {
			spec: "El protocolo completo, con índice y búsqueda .",
			api: "Cada función y cada tipo de TypeScript, Go y Rust, a partir del código.",
			start: "Instalar, un primer proyecto en TS, Go y Rust, flujos.",
			app: "Guías paso a paso para la aplicación de escritorio.",
			examples: "Primer nodo, métodos en TS, Go y Rust, streams, invitaciones.",
			downloads: "Aplicación y comando: con la primera versión publicada.",
		},
		whatTitle: "Qué hace",
		features: [
			["Llamadas", "Una sola primitiva para llamada, notificación y streams source, sink y dúplex, con créditos, cancelación y tiempos límite. Los argumentos se comprueban con los esquemas de $describe."],
			["Derechos", "Los tokens Biscuit con Datalog deciden quién puede llamar a qué: por método o prefijo, mediante grupos, por tiempo limitado, revocables."],
			["Cifrado", "Noise IK de extremo a extremo. El perfil por defecto pq añade ML-KEM-768 contra los ordenadores cuánticos y sellos ML-DSA-65 en los tokens. Poco tráfico: un handshake clásico ocupa 222 bytes."],
			["Encontrarse", "Registros de direcciones y tickets firmados, mDNS en la LAN, relays, hole punching, mapeo de puertos, IPv6 y WebSocket también desde el navegador."],
			["Invitaciones", "Un enlace o código QR con un código de un solo uso; ambas partes comparan un número. Tus propios dispositivos quedan vinculados."],
			["Balanceo de carga", "Las llamadas van al proveedor con menos carga que cumple lo que necesita la llamada, opcionalmente dentro de grupos y zonas."],
			["Protección de datos", "Un registro de auditoría seudónimo con conservación breve, exportación y borrado por peer (RGPD, LPD suiza)."],
		],
		command:
			"El comando {cmd} inicia nodos con el motor {rust}, {node} o {go}, los gestiona y emite roots, tokens y tickets. La aplicación de escritorio hace lo mismo con una interfaz; sus claves se quedan en su parte en Rust.",
		getTitle: "Instalar",
		getText: "El protocolo es un borrador (especificación {version}). Todavía no hay ningún paquete publicado; estos comandos funcionarán a partir de la primera versión.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 24.12 o posterior; también funciona en el navegador mediante WebSocket." },
		go: { label: "Go", note: "Nombre del paquete: alligator." },
		rust: { label: "Rust (crates.io)", note: "En el código: use alligator::*;" },
		cli: { label: "Comando alligator", note: "Inicia y gestiona nodos, emite roots, tokens y tickets." },
	},
	downloads: {
		title: "Descargas",
		description: "La aplicación de escritorio de Alligator, el comando alligator y las bibliotecas: con la primera versión publicada.",
		comingTitle: "Con la primera versión publicada",
		comingText: "Todavía no hay nada publicado. Con la primera versión encontrarás aquí:",
		app: "la aplicación de escritorio, con instalador y actualizaciones firmadas;",
		cmd: "el comando alligator.",
		libsTitle: "Bibliotecas y comando",
		libsText: "Estos son los nombres de los paquetes para la primera versión:",
	},
	spec: {
		title: "Especificación",
		description:
			"La especificación del protocolo Alligator v2: identidad, handshake, llamadas, derechos, gestión, NAT traversal, protección de datos.",
		kicker: "Especificación · borrador {version}",
		license:
			"«{title}», colaboradores de Alligator, con licencia {cc}. Se muestra sin cambios, convertida de Markdown a HTML. Los ejemplos de código que contiene también pueden usarse bajo MIT OR Apache-2.0; el nombre «Alligator» no está licenciado.",
		licenseTranslated:
			"«{title}», traducida del original en alemán por los colaboradores de Alligator, con licencia {cc}. Convertida de Markdown a HTML. Los ejemplos de código que contiene también pueden usarse bajo MIT OR Apache-2.0; el nombre «Alligator» no está licenciado.",
		side: "Búsqueda e índice",
		search: "Buscar en la especificación",
		searchHint: "p. ej. {word}",
		none: "No se encontró nada.",
		one: "1 sección encontrada.",
		many: "{n} secciones encontradas.",
		more: "{n} secciones encontradas, se muestran las primeras {shown}.",
		contents: "Índice",
		contentsLabel: "Índice de la especificación",
		anchor: "Enlace a {title}",
		onlyGerman: "Por ahora solo en alemán",
		onlyGermanText:
			"Todavía no existe una versión en español de la especificación: el texto de abajo es el original en alemán. La búsqueda y el índice usan sus palabras en alemán; tu navegador puede traducir el texto.",
		original: "original en alemán",
		translated: "Traducción",
		translatedText:
			"Esta es una traducción del {original}. Si difieren, vale el texto alemán.",
		fallback: "Todavía no en español",
		fallbackText:
			"Todavía no existe una versión en español de la especificación: abajo está la traducción al inglés del {original}. Si difieren, vale el texto alemán; tu navegador puede traducir la página.",
		behind:
			"El {original} ha cambiado desde esta traducción del borrador {from}; los últimos cambios por ahora solo están en alemán.",
	},
	api: {
		title: "Referencia de la API",
		description: "Referencia de las bibliotecas de Alligator para TypeScript, Go y Rust, generada a partir de su código.",
		lead: "Cada función, tipo y constante públicos de las tres bibliotecas, leídos del código y sus comentarios cada vez que se construye este sitio.",
		translated: "Traducción",
		translatedText: "Las descripciones están traducidas de los comentarios en inglés del código. Si difieren, prevalece la {original}. Los nombres, las firmas y el código se quedan como están.",
		original: "versión en inglés",
		untranslated: "Texto original en inglés, aún sin traducir",
		alsoIn: "También en",
		library: "API de {name}",
		count: "{n} entradas en {m} {unit}",
		modules: "módulos",
		files: "archivos",
		moduleList: "Módulos",
		fileList: "Archivos",
		install: "Instalar",
		use: "En el código",
		search: "Buscar en la API de {name}",
		searchHint: "p. ej. call",
		none: "No se encontró nada.",
		one: "1 entrada encontrada.",
		many: "{n} entradas encontradas.",
		more: "{n} entradas encontradas, se muestran las primeras {shown}.",
		source: "Código fuente",
		sourceOf: "Código fuente de {name} en GitHub",
		contents: "Índice",
	},
	app: {
		title: "Aplicación de escritorio",
		get: "La aplicación llega con la primera versión: {downloads}.",
	},
	start: {
		title: "Primeros pasos",
		description: "Primeros pasos con Alligator: instalarlo, crear una red y un nodo, escribir métodos en TypeScript, Go o Rust, probarlos con el comando alligator o con la app e iniciar un segundo nodo.",
		lead: "Tu primer nodo en cinco pasos: instala Alligator, crea una red, inicia un nodo con métodos propios en TypeScript, Go o Rust, pruébalo con el comando {cmd} o con la app y añade un segundo.",
		notYet: "Todavía no hay nada publicado como paquete: los comandos de instalación funcionarán con la primera versión. Hasta entonces, los ejemplos del repositorio se ejecutan con su código.",
		installTitle: "1. Instalar Alligator",
		installText: "El comando {cmd} crea redes y nodos y llama a métodos. Con la primera versión estará en {downloads}; con Rust también funciona así:",
		installApp: "Si prefieres hacer clic, usa la app de escritorio, también en {downloads}. Para tu proyecto necesitas además Node.js 24.12 o posterior, Go o Rust.",
		netTitle: "2. Crear una red y un nodo",
		netText: "En una carpeta nueva {folder}: {rootInit} crea el root, la clave maestra de tu red, y pide una frase de contraseña que lo cifra. {nodeInit} crea un nodo que confía en ese root y escucha en el puerto 4100 de este equipo.",
		netFiles: "Después la carpeta contiene {root} (el root, secreto), {rootId} (su ID público), {seed} (la clave del nodo: no la compartas nunca ni la subas nunca al repositorio), {json} (los ajustes) y {datalog} (quién puede llamar a qué).",
		projectTitle: "3. Escribir métodos e iniciar el nodo",
		projectText: "Elige tu lenguaje. La misma carpeta {folder} se convierte en un proyecto; su programa inicia el nodo desde {json} con dos métodos propios: {hello} responde una vez, {count} es un stream y envía números uno tras otro, después un resultado.",
		language: "Lenguaje de programación",
		setup: "Crear el proyecto",
		run: "Ejecutar",
		started: "Cada uno de los tres programas se presenta así y sigue en marcha hasta que lo detengas con Ctrl+C:",
		output: "Salida",
		tryTitle: "4. Probar",
		tryText: "Deja el nodo en marcha y abre un segundo terminal en la carpeta {folder}. El comando y la app llegan al nodo a través de {json}, por su acceso local en este equipo; para eso no hace falta ningún token.",
		cliTitle: "Con el comando alligator",
		methodsText: "¿Qué métodos ofrece el nodo? Los tuyos aparecen entre los integrados ({admin}, {node}):",
		callText: "Después llama a {hello} y {count}. Los argumentos son JSON, si no, texto: world pasa a ser el texto \"world\", 3 el número 3.",
		appTitle: "Con la app",
		appSteps: [
			"En el área de trabajo «Nodos», haz clic en «Conectar dispositivo».",
			"En «O un nodo en este equipo (node.json)», elige el archivo {json} de la carpeta {folder} y haz clic en «Conectar».",
			"Selecciona el nodo en la lista. En «Métodos» están {hello} y {count}: haz clic en {hello}, escribe world y haz clic en «Probar». La respuesta aparece debajo.",
			"En {count}, escribe un número: los números llegan uno tras otro, al final el resultado.",
		],
		secondTitle: "5. Un segundo nodo",
		secondText: "Todo nodo con la misma clave de app y el mismo root forma parte de tu red. Crea un segundo en la subcarpeta {second}, en el puerto 4101:",
		secondRun: "Inicia el mismo programa en otro terminal, esta vez con su {json}:",
		balanceText: "Ahora dos nodos ofrecen {hello}. Con {balance} el comando reparte la llamada y llama al nodo de menor coste; {candidates} muestra en su lugar la clasificación de ambos nodos.",
		secondApp: "En la app conectas el segundo nodo del mismo modo. Para un método que ofrecen ambos, «Balanceo de carga: candidatos» muestra los dos nodos y «Llamar de forma distribuida» elige uno.",
		tokensText: "Para que los nodos puedan llamarse entre sí, reciben derechos: como token de tu root o mediante una invitación. Más en {firstNode} e {invitations}.",
		moreTitle: "Para seguir leyendo",
		streamsText: "{count} es una source: el proveedor envía items y después un resultado. También existen call (como {hello}), notify (sin respuesta), sink (quien llama envía items) y duplex (envían ambos). Un ejemplo con los cinco tipos: {ts}, {go}, {rust}.",
		tutorial: "Tutorial",
		apiRef: "Referencia de la API",
	},
	examples: {
		title: "Ejemplos",
		description: "Tutoriales paso a paso de Alligator: primer nodo, métodos en TypeScript, Go y Rust, streams, invitaciones, balanceo de carga, navegador.",
		lead: "Tutoriales paso a paso: qué instalar, qué archivos escribir, cómo arrancarlo y cómo comprobar que funciona. Cada paso se ejecutó con el código actual; en tu equipo los ID de par, tickets y tokens serán otros.",
		all: "Todos los ejemplos",
		need: "Qué necesitas",
		needs: {
			cli: "El comando `alligator`. Antes de la primera versión lo compilas desde el repositorio (necesita Rust; tarda varios minutos):",
			ts: "Node.js 24.12 o más reciente y la biblioteca de TypeScript. Antes de la primera versión clonas el repositorio una vez y compilas la biblioteca (`npm run build`, de nuevo tras cada `git pull`); en tu proyecto, `npm install /path/to/alligator/js` la enlaza (`/path/to/alligator` es la carpeta del clon):",
			go: "Go 1.27 o más reciente. `go get alligator.is/go` ya funciona: toma el módulo del repositorio.",
			rust: "Rust 1.89 o más reciente. Antes de la primera versión, `cargo add` toma el crate del repositorio.",
		},
		terminals: "Los comandos se ejecutan en un terminal; la etiqueta de cada bloque dice en cuál (el terminal 1 ejecuta el nodo, el terminal 2 habla con él). En Windows usa PowerShell; en Git Bash ejecuta antes `export MSYS_NO_PATHCONV=1`, si no convierte direcciones como `/ip4/…` en rutas de archivo. `root init` pide una frase de contraseña que cifra la clave del root; los scripts pueden ponerla en `ALLIGATOR_PASSPHRASE`. El comando habla alemán en sistemas alemanes e inglés en todos los demás; las salidas que se muestran aquí están en inglés.",
		steps: "Paso a paso",
		test: "Pruébalo",
		stop: "Detener y limpiar",
		stopText: "Pulsa Ctrl+C en cada terminal que ejecuta un nodo. Las carpetas contienen secretos: `node.seed`, `*.root`, `admin.seed` y los archivos de tokens, y junto a cada node.json las carpetas que crea el nodo (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Nunca los subas al repositorio; un `.gitignore` para el proyecto:",
		output: "Salida",
		terminal: "Terminal {n}",
		readOn: "Para saber más",
		inRepo: "En el repositorio:",
		items: {
			"first-node": {
				title: "Tu primer nodo",
				summary: "Crear un root y un nodo, arrancarlo y dejar que un segundo dispositivo lo llame.",
				intro: "Un nodo ofrece métodos a sus pares. El root es tu clave maestra: los nodos confían en él, y los tokens que firma deciden quién puede llamar a qué. Aquí creas ambos con el comando alligator, arrancas el nodo, lo examinas y dejas entrar a un segundo dispositivo.",
				needs: ["El comando `alligator`, nada más: este nodo solo tiene sus métodos incorporados."],
				steps: [
					{
						title: "Crear un root",
						text: "`root init` pide una frase de contraseña y guarda la clave del root cifrada en `my-net.root`; al lado, `my-net.root.id` contiene el ID público del root (`bq…`). Guarda la frase: la necesitas para emitir tokens.",
					},
					{
						title: "Crear el nodo",
						text: "`node init` escribe `node.seed` (la clave secreta del nodo), `node.json` (su configuración) y `access.datalog` (los derechos de los grupos). La app key separa tu red de las demás: solo los nodos con la misma app key pueden hablar entre sí.",
					},
					{
						title: "Ver node.json y comprobarlo",
						text: "`mode: closed` solo deja entrar a pares con un token válido de uno de los `roots`. `listen` contiene las direcciones como multiaddr; 127.0.0.1 mantiene el nodo en este equipo. `node check` informa de todos los errores a la vez.",
					},
					{
						title: "Arrancar el nodo",
						text: "El nodo se ejecuta hasta que lo detienes. Además de su dirección de red escucha en una tubería local (en Linux y macOS un archivo socket): los comandos en el mismo equipo lo alcanzan ahí sin token.",
					},
					{
						title: "Examinar el nodo en marcha",
						text: "Abre un segundo terminal en la carpeta superior a `first-node`. Un nodo sin métodos propios solo ofrece sus métodos incorporados `admin.` y `node.`; los tutoriales de métodos añaden los tuyos.",
					},
					{
						title: "Un segundo dispositivo: su ID de par",
						text: "El segundo dispositivo es un tercer terminal en la misma carpeta superior; en un segundo equipo real funciona igual. `node whoami` crea su identidad (`admin.seed`) y muestra su ID de par.",
					},
					{
						title: "Un token para el segundo dispositivo",
						text: "De vuelta en el terminal 2: el root firma un token que permite solo a este par llamar a `admin.status` durante siete días. Sin `--file` el comando busca `root.root`.",
					},
					{
						title: "El ticket del nodo",
						text: "Un ticket (`alg1…`) contiene el ID de par y las direcciones del nodo, para compartirlo como texto o código QR (`--qr`). El segundo dispositivo lo lee con `ticket show`.",
					},
				],
				test: [
					{
						title: "Llamar al nodo desde el segundo dispositivo",
						text: "Por la red, con el ID de par y la dirección del ticket, el token y la app key:",
					},
					{
						title: "Un método sin derecho se rechaza",
						text: "El token solo permite `admin.status`, así que el nodo responde `403`. Su registro de auditoría anota el rechazo.",
					},
				],
			},
			"methods-typescript": {
				title: "Métodos en TypeScript",
				summary: "Escribir métodos y un stream en TypeScript, hacer que un nodo los ofrezca, llamarlos y probarlos.",
				intro: "Los métodos son funciones sencillas con un nombre, un número y una descripción de sus argumentos. Un nodo arrancado con `--module` los carga de un archivo TypeScript; no hace falta ningún paso de compilación.",
				needs: ["El comando `alligator`.", "Node.js 24.12 o más reciente y la biblioteca de TypeScript."],
				steps: [
					{
						title: "Crear un proyecto",
						text: "El nodo carga tu módulo con la biblioteca de esta carpeta, así que necesita un `package.json` con `type: module`.",
					},
					{ title: "Crear un root y un nodo", text: "Como en el primer nodo: un root y un nodo que confía en él." },
					{
						title: "Escribir los métodos",
						text: "`echo` es una llamada: una respuesta por llamada. `count` es una source: envía elementos y luego un resultado. Los ID del 0 al 7 pertenecen al protocolo. `describe` indica a quien llama los argumentos y el resultado; el nodo comprueba cada llamada antes de que se ejecute tu handler.",
					},
					{ title: "Arrancar el nodo con el módulo", text: "El nodo ofrece ahora dos métodos propios." },
					{ title: "Ver los métodos", text: "En un segundo terminal en la misma carpeta. `--schema` muestra también argumentos y resultados." },
					{
						title: "Llamarlos",
						text: "Los argumentos son JSON cuando se puede, si no texto. Una source imprime sus elementos uno por línea y luego su resultado. Otros pares llaman igual por la red con un token: mira el primer nodo.",
					},
				],
				test: [
					{
						title: "Los argumentos erróneos se rechazan",
						text: "`42` es un número, no un texto, y `count` permite como mucho 100: el nodo responde `400` antes de que se ejecute el handler.",
					},
					{
						title: "Una prueba automática",
						text: "La prueba arranca un nodo con tus métodos y alguien que llama en un solo proceso, con claves de prueba fijas, y los llama por 127.0.0.1.",
					},
				],
			},
			"methods-go": {
				title: "Métodos en Go",
				summary: "Un nodo en Go con métodos y códigos de error propios, llamado con el comando y probado con go test.",
				intro: "En Go tu programa es el nodo: carga node.json y ofrece una lista de métodos, cada uno un handler que recibe un contexto y la petición.",
				needs: ["El comando `alligator`.", "Go 1.27 o más reciente."],
				steps: [
					{ title: "Crear un proyecto", text: "`go get alligator.is/go` añade la biblioteca (paquete `alligator`)." },
					{ title: "Crear un root y un nodo", text: "Como en el primer nodo: un root y un nodo que confía en él." },
					{
						title: "Escribir el programa",
						text: "`add` y `div` toman dos enteros sin signo; gracias al esquema en `Describe`, el nodo rechaza todo lo demás antes de que se ejecute el handler. `div` devuelve un error propio con código 1000. `RunNode` arranca el nodo desde node.json con tus métodos.",
					},
					{ title: "Ejecutarlo", text: "El programa muestra su ID de par y sus direcciones y se ejecuta hasta Ctrl+C." },
					{ title: "Llamar a los métodos", text: "En un segundo terminal en la misma carpeta, por la tubería o el socket local." },
					{
						title: "Errores y sus códigos",
						text: "Desde 1000 son tus propios códigos. 400 viene del esquema, 404 significa que ese método no existe.",
					},
				],
				test: [
					{
						title: "Una prueba automática",
						text: "Dos nodos en una prueba, con claves de prueba fijas y sin node.json: un proveedor con tus métodos y alguien que llama.",
					},
				],
			},
			"methods-rust": {
				title: "Métodos en Rust",
				summary: "Un nodo en Rust sobre Tokio con métodos y códigos de error propios, llamado con el comando y probado con cargo test.",
				intro: "En Rust tu programa es el nodo: el crate alligator-is (en el código `alligator`) carga node.json y ofrece tus métodos con handlers asíncronos.",
				needs: ["El comando `alligator`.", "Rust 1.89 o más reciente."],
				steps: [
					{
						title: "Crear un proyecto",
						text: "Además de la biblioteca: Tokio para el código asíncrono y Ctrl+C, y `serde_json` para escribir el esquema en JSON.",
					},
					{ title: "Crear un root y un nodo", text: "Como en el primer nodo: un root y un nodo que confía en él." },
					{
						title: "Escribir el programa",
						text: "`add` y `div` toman dos enteros sin signo; gracias al esquema en `describe`, el nodo rechaza todo lo demás antes de que se ejecute el handler. `div` devuelve un error propio con código 1000. `run_node` arranca el nodo desde node.json con tus métodos.",
					},
					{ title: "Ejecutarlo", text: "La primera compilación tarda unos minutos. El programa muestra su ID de par y sus direcciones y se ejecuta hasta Ctrl+C." },
					{ title: "Llamar a los métodos", text: "En un segundo terminal en la misma carpeta, por la tubería o el socket local." },
					{
						title: "Errores y sus códigos",
						text: "Desde 1000 son tus propios códigos. 400 viene del esquema, 404 significa que ese método no existe.",
					},
				],
				test: [
					{
						title: "Una prueba automática",
						text: "Dos nodos en una prueba, con claves de prueba fijas y sin node.json: un proveedor con tus métodos y alguien que llama. `main.rs` ya declara el módulo `tests`.",
					},
				],
			},
			streams: {
				title: "Streams",
				summary: "Llamada, notify, source, sink y duplex: un método de cada tipo, llamado desde la línea de comandos, con cancelación, tiempo límite y créditos.",
				intro: "Cada llamada tiene argumentos y un resultado y, si hace falta, un flujo de elementos de entrada, de salida o en ambos sentidos. Los créditos evitan que un emisor rápido inunde a un receptor lento; una llamada se puede cancelar y tiene un tiempo límite.",
				needs: ["El comando `alligator`.", "Node.js 24.12 o más reciente y la biblioteca de TypeScript."],
				steps: [
					{
						title: "Ejecutar el ejemplo del repositorio",
						text: "Un programa con un proveedor y alguien que llama, que usa los cinco tipos. El mismo ejemplo existe en Go (`go run ./examples/streams` en `go`) y en Rust (`cargo run --example streams`).",
					},
					{ title: "Crear un proyecto, un root y un nodo", text: "Como en los métodos en TypeScript." },
					{
						title: "Escribir un método de cada tipo",
						text: "`kind` dice qué fluye: una llamada (por defecto), notify (sin respuesta), source (el nodo envía elementos), sink (quien llama envía elementos) o duplex (ambos). `slow` tiene un plazo: `timeoutS: 2`. El módulo escribe con `console.log`, que aparece en el terminal del nodo.",
					},
					{ title: "Arrancar el nodo", text: "" },
					{
						title: "Llamada y notify",
						text: "Un notify no recibe respuesta; su línea aparece en el terminal 1: `log: hello without reply`.",
					},
					{ title: "Source", text: "El nodo envía los elementos; el comando imprime cada uno en una línea y luego el resultado." },
					{
						title: "Sink",
						text: "El comando envía cada línea de su entrada como elemento, aquí los números del 1 al 100, e imprime el resultado.",
					},
					{ title: "Duplex", text: "Ambos envían: cada texto entra, vuelve en mayúsculas, y el resultado los cuenta." },
					{
						title: "Cancelar",
						text: "Arranca una source lenta (500 ms entre elementos) y pulsa Ctrl+C en el terminal 2. El comando envía CANCEL (499), el nodo detiene el handler; el terminal 1 muestra `count: cancelled by the caller`.",
					},
					{
						title: "Tiempo límite",
						text: "`slow` puede tardar como mucho 2 segundos. Después, el nodo termina la llamada con `504`.",
					},
					{
						title: "Créditos",
						text: "Cada sentido de un stream empieza con 16 créditos; quien lee concede más a medida que procesa los elementos. Este programa lee un elemento cada 100 ms y muestra que el emisor rápido espera.",
					},
				],
				test: [
					{
						title: "Casos de error",
						text: "Un argumento erróneo, un argumento que falta y un método desconocido:",
					},
				],
			},
			invitations: {
				title: "Invitaciones",
				summary: "Dar derechos a otro dispositivo con una invitación en vez de copiar tokens, confirmarla con un número y revocarla.",
				intro: "Una invitación (`ali1…`, también como código QR o enlace `alligator://invite/…`) contiene un código de un solo uso. El dispositivo que la canjea recibe los derechos de los grupos elegidos; con `--confirm` ambos lados muestran un número para comparar.",
				needs: ["El comando `alligator`.", "Node.js 24.12 o más reciente y la biblioteca de TypeScript: el grupo necesita un método al que llamar."],
				steps: [
					{
						title: "Crear el nodo A",
						text: "El nodo A no necesita un root tuyo: crea su propio root de invitaciones para los tokens que da.",
					},
					{
						title: "Activar las invitaciones",
						text: "Edita `node-a/node.json`: `invite.groups` enumera los grupos que una invitación puede dar. La invitación lleva la dirección de escucha; `announce` solo hace falta si otros llegan al nodo por otra dirección. Con el nodo en marcha: `alligator node config set invite.groups='[\"friends\"]'` y luego reinícialo.",
					},
					{
						title: "Un método y el derecho del grupo",
						text: "Los grupos reciben sus derechos en `access.datalog`: los miembros de `friends` pueden llamar a `echo`.",
					},
					{ title: "Arrancar el nodo A", text: "" },
					{
						title: "Crear una invitación",
						text: "En un segundo terminal, dentro de `node-a`. `--confirm` te deja revisar cada canje, `--net` pone la app key en la invitación. Se puede canjear una vez en 24 horas; el código solo está en este texto.",
					},
					{ title: "Esperar el canje", text: "`invite confirm` muestra cada canje que espera tu respuesta." },
					{
						title: "Aceptarla en el otro dispositivo",
						text: "En un tercer terminal: `node init --invite` crea el nodo B con la app key de la invitación y la canjea. Muestra un número de comparación.",
					},
					{
						title: "Comparar los números",
						text: "El terminal 2 muestra el mismo número. Si coincide, responde `y`. El nodo B tiene ahora en `node-b/held/` un token para el grupo `friends`; los programas del nodo B lo usan cuando llaman al nodo A.",
					},
					{
						title: "Tus propios dispositivos",
						text: "`--device` invita a un dispositivo tuyo: ambos nodos intercambian sus roots de invitaciones y pueden llamar a los grupos del otro.",
					},
				],
				test: [
					{ title: "Listar las invitaciones", text: "Pulsa Ctrl+C en el terminal 2 para terminar `invite confirm`. La lista muestra quién canjeó la invitación." },
					{ title: "Llamar al nodo A como nodo B", text: "En el terminal 3: `--as node-b` llama con la identidad del nodo B y el token de `node-b/held/`. El ID de par del nodo A es el que aparece arriba tras `from`." },
					{ title: "Revocarla", text: "El token del nodo B deja de funcionar enseguida: la misma llamada desde el terminal 3 ahora falla." },
				],
			},
			"load-balancing": {
				title: "Balanceo de carga",
				summary: "Tres nodos ofrecen el mismo método; las llamadas van al que tiene más espacio, a un grupo o a una zona.",
				intro: "Los nodos pueden informar de su carga. Una llamada distribuida elige un proveedor según la carga y según lo que la llamada necesita (must, should, important), y se puede limitar a grupos y zonas como `zone:ch`.",
				needs: ["El comando `alligator`.", "Node.js 24.12 o más reciente y la biblioteca de TypeScript."],
				steps: [
					{ title: "Crear un proyecto y un root", text: "" },
					{ title: "Crear tres nodos", text: "Mismo root, misma app key, una carpeta y un puerto cada uno." },
					{
						title: "Activar los informes de carga",
						text: "Añade `\"load\": true` en `a/node.json`, `b/node.json` y `c/node.json`. Sin eso, un nodo no informa de nada.",
					},
					{ title: "Escribir el método", text: "El mismo método en cada nodo; responde con el nombre de la carpeta de su nodo." },
					{ title: "Arrancar los tres nodos", text: "Un terminal cada uno, todos en la carpeta `lb`." },
					{
						title: "Ver la clasificación",
						text: "En un cuarto terminal. `--candidates` muestra en qué orden se elegirían los nodos, y por qué: coste, parte libre, llamadas abiertas, CPU, RAM, ancho de banda, grupos. Los ID de par se acortan a sus seis primeros y seis últimos caracteres; las llamadas abiertas cuentan solo las llamadas de la aplicación en curso, no esta consulta.",
					},
					{
						title: "Repartir las llamadas",
						text: "`cost` (por defecto) elige según la carga, `roundRobin` por turnos, `key` envía la misma clave al mismo nodo.",
					},
					{
						title: "Decir qué necesita la llamada",
						text: "`must` descarta nodos, `should` los ordena, `important` pondera lo que importa. Aquí ningún nodo tiene GPU, así que la llamada se rechaza.",
					},
					{
						title: "Limitar la elección a una zona",
						text: "Una zona es un grupo que el nodo demuestra con un token del root. Toma el ID de par de cada nodo de `node status`, emite los tokens y ponlos en los nodos; después `--group` limita la elección.",
					},
				],
				test: [
					{
						title: "Un nodo cae",
						text: "Pulsa Ctrl+C en el terminal 1 (nodo a): las llamadas van a b y c.",
					},
				],
			},
			browser: {
				title: "En el navegador por WebSocket",
				summary: "Una página web estática se conecta a un nodo y llama a sus métodos, streams incluidos.",
				intro: "La biblioteca de TypeScript también funciona en navegadores. Una página se conecta por WebSocket con un ticket y un token; no guarda ninguna clave de root. Un nodo detrás de https necesita `/tls/ws` o un proxy inverso con TLS.",
				needs: ["El comando `alligator`.", "Node.js 24.12 o más reciente, git, Python (u otro servidor web estático) y un navegador."],
				steps: [
					{
						title: "Construir la biblioteca y la página",
						text: "La biblioteca se convierte en JavaScript sencillo sin bundler; la página es el ejemplo del repositorio.",
					},
					{
						title: "Crear el nodo",
						text: "En su propia carpeta, para que el servidor web nunca sirva `node.seed` ni el root. `/ws` es la dirección WebSocket.",
					},
					{
						title: "Permitir el origen de la página",
						text: "Añade `ws.origins` en `node/node.json`; sin eso, el nodo rechaza todo navegador.",
					},
					{ title: "Arrancar el nodo", text: "" },
					{ title: "Servir la página", text: "En un segundo terminal. Solo en 127.0.0.1." },
					{ title: "Crear un ticket", text: "En un tercer terminal, solo con la dirección WebSocket." },
					{
						title: "Un token para la página",
						text: "Abre exactamente `http://localhost:8080/` (`127.0.0.1` sería otro origen). Pega el ticket; la página muestra su propio ID de par. Emite un token para él, pégalo (`alt1…`) y pulsa Connect. No recargues la página: su identidad desechable cambiaría y el token ya no valdría.",
					},
				],
				test: [
					{ title: "Llamar a echo", text: "La página lista los métodos del nodo. Elige `echo`, escribe `[\"hello\"]` y pulsa Call." },
					{ title: "Leer un stream y cancelarlo", text: "Elige `count`, escribe `[20]`, pulsa Call y luego Cancel." },
				],
			},
		},
	},
	footer: {
		licenses: "Licencias",
		code: "Código: a elegir {mit} o {apache} (MIT OR Apache-2.0).",
		texts: "Especificación, documentación y textos de este sitio: {cc}, colaboradores de Alligator.",
		name: "El nombre «Alligator» no está licenciado.",
		contactTitle: "Contacto:",
		contact: "{repo}; para preguntas y errores, los {issues}.",
		repo: "alligator-is/alligator en GitHub",
		issues: "issues",
	},
	notFound: { title: "No encontrada", text: "Esta página no existe. Ir a la {home}.", home: "página de inicio" },
}
