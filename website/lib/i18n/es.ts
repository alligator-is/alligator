import type { Dict } from "./en"

export const es: Dict = {
	nav: { start: "Primeros pasos", spec: "Especificación", api: "API", examples: "Guías", app: "App", downloads: "Descargas", main: "Menú principal", language: "Idioma", repo: "Código fuente en GitHub" },
	skip: "Ir al contenido",
	preview: "Vista previa: este sitio aún no está publicado.",
	code: { copy: "Copiar", copied: "Copiado" },
	home: {
		title: "Alligator – RPC peer-to-peer cifrado",
		description:
			"Alligator v2: RPC peer-to-peer cifrado. Los nodos ofrecen métodos, los tokens Biscuit deciden quién puede llamar a qué; Noise y ML-KEM; nativo en Rust, Go y TypeScript.",
		kicker: "Alligator v2 · borrador {version}",
		h1: "RPC peer-to-peer cifrado",
		lead: "Los nodos ofrecen métodos y los tokens Biscuit deciden quién puede llamar a qué. Las conexiones se cifran con Noise y, por defecto, también con ML-KEM, resistente a los ordenadores cuánticos. Nativo en Rust, Go y TypeScript, sin FFI, con el comando {cmd} y una aplicación de escritorio.",
		start: "Empezar",
		readSpec: "Leer la especificación",
		pagesLabel: "Páginas",
		pages: {
			spec: "El protocolo completo, con índice y búsqueda .",
			api: "Cada función y cada tipo de Rust, Go y TypeScript, a partir del código.",
			start: "Instalar, un primer proyecto en Rust, Go y TS, flujos.",
			app: "Guías paso a paso para la aplicación de escritorio.",
			examples: "Primer nodo, métodos en Rust, Go y TS, streams, invitaciones.",
			downloads: "La app para Windows y Linux, el comando y las bibliotecas para Rust, Go y npm.",
		},
		whatTitle: "Qué hace",
		features: [
			["Llamadas", "Una sola primitiva para llamada, notificación y streams source, sink y dúplex, con créditos, cancelación y tiempos límite. Los argumentos se comprueban con los esquemas de $describe."],
			["Derechos", "Los tokens Biscuit con Datalog deciden quién puede llamar a qué: por método o prefijo, mediante grupos, por tiempo limitado, revocables."],
			["Cifrado", "Noise IK de extremo a extremo. El perfil por defecto pq añade ML-KEM-768 contra los ordenadores cuánticos y sellos ML-DSA-65 en los tokens. Poco tráfico: un handshake clásico ocupa 222 bytes."],
			["Encontrarse", "Registros de direcciones y tickets firmados, mDNS en la LAN, relays, hole punching, mapeo de puertos, IPv6, QUIC junto a TCP y WebSocket también desde el navegador."],
			["Invitaciones", "Un enlace o código QR con un código de un solo uso; no copias ningún archivo. Tus propios dispositivos quedan vinculados."],
			["Balanceo de carga", "Las llamadas van al proveedor con menos carga que cumple lo que necesita la llamada, opcionalmente dentro de grupos y zonas."],
			["Protección de datos", "Un registro de auditoría seudónimo con conservación breve, exportación y borrado por peer (RGPD, LPD suiza)."],
		],
		command:
			"El comando {cmd} inicia nodos con el motor {rust}, {go} o {node}, los gestiona y emite roots, tokens y tickets. La aplicación de escritorio hace lo mismo con una interfaz; sus claves se quedan en su parte en Rust.",
		getTitle: "Instalar",
		getText: "El protocolo todavía es un borrador (especificación {version}) y los paquetes son una alfa: el formato y la API aún pueden cambiar.",
	},
	install: {
		npm: { label: "TypeScript (npm)", note: "Node.js 26 o posterior; también funciona en el navegador mediante WebSocket." },
		go: { label: "Go", note: "Nombre del paquete: alligator." },
		rust: { label: "Rust (crates.io)", note: "En el código: use alligator::*;" },
		cli: { label: "Comando alligator", note: "Inicia y gestiona nodos, emite roots, tokens y tickets." },
	},
	downloads: {
		title: "Descargas",
		description: "La aplicación de escritorio para Windows y Linux, el comando alligator y las bibliotecas para Rust, Go y npm.",
		programsTitle: "Programas para descargar",
		programsText: "La aplicación de escritorio, versión {version}, es una alfa: todavía está en desarrollo, puede haber errores. El comando {cmd} está en cada instalador y también existe como archivo único.",
		system: "Sistema",
		file: "Archivo",
		files: {
			windows: "Windows 10 u 11",
			deb: "Debian 12, Ubuntu 22.04 o posterior",
			rpm: "Fedora",
			cmdWindows: "Solo el comando, Windows",
			cmdLinux: "Solo el comando, Linux",
			cmdLinuxX64: "Solo el comando, cualquier Linux (x86_64)",
			cmdLinuxArm64: "Solo el comando, cualquier Linux (ARM64)",
		},
		more: "Sumas de comprobación, licencias y cómo instalar cada archivo: {release}.",
		release: "versión en GitHub",
		notesTitle: "Conviene saber",
		notes: [
			"Windows avisa antes de iniciar, porque el instalador no tiene una firma de pago. Compara primero la suma de comprobación; después, “Más información” y “Ejecutar de todas formas” lo inicia.",
			"Cambia el nombre del archivo único a `alligator` (Windows: `alligator.exe`) y ponlo en una carpeta de tu `PATH`. En Linux, hazlo antes ejecutable con `chmod +x`.",
			"La app todavía no busca versiones nuevas.",
			"Para macOS aún no hay app. Allí puedes compilar el comando con Rust, mira más abajo.",
		],
		libsTitle: "Bibliotecas y comando",
		libsText: "Así los obtienes:",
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
		description: "Referencia de las bibliotecas de Alligator para Rust, Go y TypeScript, generada a partir de su código.",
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
		get: "La app existe como alfa para Windows y Linux: {downloads}.",
	},
	start: {
		title: "Primeros pasos",
		description: "Primeros pasos con Alligator: instalarlo, crear un proyecto y un servicio en Rust, Go o TypeScript, iniciarlo, llamarlo, añadir un método propio y probarlo.",
		lead: "Tu primer servicio en pocos minutos: crearlo, iniciarlo, llamarlo y añadir un método propio. Tú eliges el lenguaje: Rust, Go o TypeScript.",
		words: [
			"Un **servicio** es un programa que ofrece métodos que otros pueden llamar.",
			"Una **red** son todos los servicios y dispositivos que pueden hablar entre sí. Para desarrollar existe la red `dev`, que solo funciona en tu equipo.",
			"El **root** es la clave maestra de una red. Decide quién puede llamar a qué.",
		],
		installTitle: "1. Instalar Alligator",
		installText: "Necesitas el comando {cmd}. Lo instalas con Rust, que lo compila; tarda unos minutos:",
		installBinstall: "Es más rápido con {tool}, que descarga el comando ya listo para Windows y Linux y solo compila en otros sistemas:",
		installReady: "Para Windows y Linux también hay un comando ya listo, sin Rust: {downloads}.",
		alpha: "Alligator todavía está en desarrollo, puede haber errores. Esto es una alfa: el formato y la API aún pueden cambiar. Usa por eso la misma versión en todos los nodos.",
		tools: "También necesitas la herramienta de tu lenguaje: Rust 1.101, Go 1.27 o Node.js 26, o posterior. Si falta, el comando te dice dónde conseguirla.",
		projectTitle: "2. Crear un proyecto",
		projectText: "Un proyecto es una carpeta para todos tus servicios. El comando la crea y pide una frase de contraseña:",
		projectRoot: "La frase de contraseña protege el root de tu red `dev`. No está en el proyecto, sino en la carpeta `.alligator` de tu carpeta de usuario; así nunca acaba en Git.",
		serviceTitle: "3. Crear un servicio",
		serviceText: "Nuestro servicio se llama `greeter`. Elige tu lenguaje:",
		language: "Lenguaje de programación",
		codeText: "El servicio ya sabe hacer dos cosas: `greeter.hello` da una respuesta, `greeter.count` envía varios números uno tras otro (un flujo). Ambos están en un solo archivo:",
		treeText: "Tu código y los ajustes están separados. Así, el mismo código puede funcionar más adelante en otra red, por ejemplo en tu servidor:",
		files: "Carpetas",
		runTitle: "4. Iniciar",
		runText: "Este comando compila e inicia todos los servicios del proyecto. Sigue en marcha hasta que pulses Ctrl+C:",
		output: "Salida",
		runKey: "En el primer inicio, el servicio crea su propia clave (`node.seed`). De ella sale su Peer-ID, es decir, su nombre en la red. La clave es secreta; el `.gitignore` del proyecto la mantiene fuera de Git. La primera compilación con Rust tarda unos minutos; después es rápido.",
		callTitle: "5. Llamar",
		callText: "Abre un segundo terminal en la carpeta `my-stack`. `--node` indica a qué servicio te refieres:",
		connectText: "No hace falta escribir `--node` cada vez: `node connect` recuerda el servicio para esta carpeta, en el archivo `admin.target.json`. Siempre es solo uno; para otro servicio, sigue indicando `--node` o conéctate de nuevo.",
		wrongText: "Si un argumento no encaja, el servicio rechaza la llamada antes de que se ejecute tu código. Aquí `x` no es un número:",
		appTitle: "O con la app de escritorio",
		appNote: "La app existe para Windows y Linux: {downloads}. Con ella se hace así:",
		appSteps: [
			"En el área de trabajo «Nodos», haz clic en «Conectar dispositivo».",
			"En «O un nodo en este equipo (node.json)», elige el archivo `networks/dev/greeter/node.json` y haz clic en «Conectar».",
			"Selecciona el nodo en la lista, haz clic en `greeter.hello` en «Métodos», escribe un nombre y haz clic en «Probar».",
		],
		addTitle: "6. Añadir un método propio",
		addText: "Inserta esta entrada al final de la lista, después de `greeter.count`:",
		addSaved: "Basta con guardar: `alligator dev` vuelve a compilar el servicio y lo reinicia. Si no compila, ves el error y la versión anterior sigue en marcha.",
		idText: "Cada método tiene un nombre y un número (`id`). Por la línea solo viaja el número, que es corto y ahorra datos. Ambos pueden aparecer una sola vez en un servicio, y tus números empiezan en 8; del 0 al 7 pertenecen a Alligator, por ejemplo para presentar derechos y para las invitaciones. No des nunca un número antiguo a otro método. En otro servicio puedes volver a usar los mismos números.",
		testTitle: "7. Probar con tests",
		testText: "El servicio trae tests. Lo inician con claves de prueba en el mismo proceso y llaman a sus métodos, sin red:",
		nextTitle: "¿Y ahora?",
		next: {
			"several-services": "permitir que un servicio llame a otro.",
			docker: "crear el servicio como contenedor y usarlo en un servidor.",
			kubernetes: "varias instancias detrás de una sola dirección.",
			invitations: "permitir que otra persona llame a tu servicio.",
			"load-balancing": "repartir las llamadas entre varios nodos.",
		},
		streams: "Un ejemplo con los cinco tipos de métodos, también con flujos en ambas direcciones: {rust}, {go}, {ts}.",
		apiRef: "Referencia de la API",
	},
	examples: {
		title: "Guías",
		description: "Tutoriales paso a paso de Alligator: primer nodo, métodos en Rust, Go y TypeScript, streams, invitaciones, varios servicios, Docker, Kubernetes, protección de datos, balanceo de carga, QUIC, navegador.",
		lead: "Tutoriales paso a paso: qué instalar, qué archivos escribir, cómo arrancarlo y cómo comprobar que funciona. Cada paso se ejecutó con el código actual; en tu equipo los ID de par, tickets y tokens serán otros.",
		all: "Todas las guías",
		need: "Qué necesitas",
		needs: {
			cli: "El comando `alligator`. Lo instalas con Rust, tarda unos minutos:",
			ts: "Node.js 26 o más reciente.",
			go: "Go 1.27 o más reciente.",
			rust: "Rust 1.101 o más reciente.",
		},
		groups: {
			start: { title: "Primeros pasos", text: "Sin escribir código, solo con el comando `alligator`: aquí conoces los nodos, el root y los tokens. Empieza aquí." },
			languages: { title: "Tus propios métodos", text: "Los mismos dos métodos en tres lenguajes. Elige el que conozcas; con uno basta." },
			more: { title: "Ir más allá", text: "Streams, invitaciones, varios servicios, reparto de carga, SSH a través de un nodo, QUIC y el navegador. Cada tutorial dice arriba en qué se basa." },
			run: { title: "En producción", text: "Llevar un servicio a un servidor: primero con Docker, luego en varias instancias con Kubernetes. Y saber qué datos sobre otros conserva y cuántas llamadas aguanta." },
		},
		stepCount: "{n} pasos",
		goal: "Al final tienes",
		sketchTitle: "Quién habla con quién",
		sketchText: "Lo que pasa en este tutorial, de arriba abajo. Las palabras en mayúsculas son mensajes del protocolo: CALL llama a un método, NOTIFY también, pero sin respuesta, ITEM es una parte de un stream, DONE el resultado, ERROR un error con su código. Todo lo demás no es un mensaje del protocolo: archivos, textos y comandos que pasas o escribes, una página del servidor web o la propia conexión.",
		tipsTitle: "Bueno saberlo",
		tips: [
			"Cada bloque dice en qué terminal se ejecuta: el terminal 1 suele ejecutar el nodo, el terminal 2 habla con él. Los bloques «Salida» muestran lo que debería aparecer; no los escribes.",
			"Donde pone `<peer-id>` o `…`, usa tus propios valores: en tu equipo los ID de par, tickets y tokens son otros.",
			"En Windows usa PowerShell. En Git Bash ejecuta antes `export MSYS_NO_PATHCONV=1`, si no convierte direcciones como `/ip4/…` en rutas de archivo.",
			"`root init` pide una frase de contraseña que cifra la clave del root; los scripts pueden ponerla en `ALLIGATOR_PASSPHRASE`.",
			"El comando habla alemán en sistemas alemanes e inglés en todos los demás; las salidas que se muestran aquí están en inglés.",
		],
		termsLabel: "Términos: {terms}",
		terms: {
			node: { name: "Nodo", text: "Un programa que ofrece métodos y acepta llamadas: en tu equipo, un servidor u otro dispositivo. Cada nodo tiene su propia clave secreta (`node.seed`)." },
			method: { name: "Método", text: "Una función que un nodo ofrece por la red, con un nombre como `admin.status` o `greeter.hello`. Los tokens deciden quién puede llamarla." },
			root: { name: "Root", text: "Tu clave maestra, cifrada con una frase de contraseña. Firma tokens, y los nodos que confían en ella los aceptan. Se queda contigo y nunca tiene que ir a un servidor." },
			token: { name: "Token", text: "Un permiso firmado por el root: qué ID de par puede llamar a qué métodos y durante cuánto tiempo. Lo guarda como archivo quien llama, o como texto `alt1…`." },
			appKey: { name: "App key", text: "Separa tu red de las demás: solo los nodos con la misma app key hablan entre sí; un token solo no basta. Es aleatoria y está en `app.key`." },
			peerId: { name: "ID de par", text: "El identificador de un nodo o dispositivo, calculado a partir de su clave secreta. Los derechos siempre pertenecen a un ID de par; una clave nueva es un ID de par nuevo." },
			ticket: { name: "Ticket", text: "Un texto `alg1…` o código QR con el ID de par y las direcciones de un nodo: quién es y dónde encontrarlo. No contiene derechos." },
			multiaddr: { name: "Multiaddr", text: "Una dirección escrita como ruta: `/ip4/127.0.0.1/tcp/4100` es la dirección IP 127.0.0.1 con el puerto TCP 4100. Un `/ws` al final significa WebSocket, y `/udp/4100/quic-v1` significa QUIC en el puerto UDP 4100." },
			group: { name: "Grupo", text: "Un nombre para varios derechos, por ejemplo `users`. Un token solo nombra el grupo; lo que permite está escrito en el nodo, en `access.datalog`." },
			invitation: { name: "Invitación", text: "Un texto `ali1…`, código QR o enlace con un código de un solo uso. Quien la canjea recibe un token para los grupos de la invitación, sin que copies archivos." },
			relay: { name: "Relay", text: "Un nodo con dirección pública a través del cual se conectan dos dispositivos que no se alcanzan directamente, por ejemplo detrás de routers. El relay no puede leer nada: la conexión sigue cifrada de extremo a extremo." },
			service: { name: "Servicio", text: "Tu programa, creado con `alligator new service`: arranca un nodo con tus métodos. Su configuración está en una carpeta propia." },
			network: { name: "Red", text: "Los nodos que confían en el mismo root y comparten la misma app key. `alligator new` crea la red `dev` para tu equipo; para servidores creas una propia, por ejemplo `prod`." },
			stream: { name: "Stream", text: "Una llamada en la que entre la petición y el resultado fluyen elementos: del nodo a ti (source), de ti al nodo (sink) o en ambos sentidos (duplex)." },
			schema: { name: "Esquema", text: "La descripción de los argumentos y del resultado de un método. El nodo comprueba cada llamada con él y rechaza las erróneas con 400 antes de que se ejecute tu código." },
			errorCode: { name: "Código de error", text: "Un número como en HTTP: 400 argumentos erróneos, 403 no permitido, 404 método desconocido, 499 cancelado, 504 sin respuesta a tiempo. Desde 1000 son los tuyos." },
		},
		prev: "Tutorial anterior",
		next: "Tutorial siguiente",
		pagerLabel: "Más tutoriales",
		charts: "Mediciones",
		system: "Sistema operativo",
		steps: "Paso a paso",
		test: "Pruébalo",
		stop: "Detener y limpiar",
		stopText: "Pulsa Ctrl+C en cada terminal que ejecuta un nodo. Las carpetas contienen secretos: `node.seed`, `app.key`, `*.root`, `admin.seed` y los archivos de tokens, y junto a cada node.json las carpetas que crea el nodo (`audit/`, `held/`, `revocations/`, `roots/`, `tokens/`). Nunca los subas al repositorio; un `.gitignore` para el proyecto:",
		output: "Salida",
		terminal: "Terminal {n}",
		readOn: "Para saber más",
		inRepo: "En el repositorio:",
		items: {
			"first-node": {
				title: "Tu primer nodo",
				summary: "Crear un root y un nodo, arrancarlo y dejar que un segundo dispositivo lo llame.",
				goal: "Un nodo en marcha que solo deja entrar a pares con un token de tu root, y un segundo dispositivo que puede llamar exactamente a un método.",
				sides: ["Root", "Nodo", "Segundo dispositivo"],
				notes: [
					"en node.json: el nodo confía en él",
					"puede llamar a admin.status durante 7 días",
					"con token y app key",
					"permitido",
					"",
					"no está en el token: rechazado",
				],
				intro: "Un nodo ofrece métodos a sus pares. El root es tu clave maestra: los nodos confían en él, y los tokens que firma deciden quién puede llamar a qué. Aquí creas ambos con el comando alligator, arrancas el nodo, lo examinas y dejas entrar a un segundo dispositivo.",
				needs: ["El comando `alligator`, nada más: este nodo solo tiene sus métodos incorporados."],
				steps: [
					{
						title: "Crear un root",
						text: "`root init` pide una frase de contraseña y guarda la clave del root cifrada en `my-net.root`; al lado, `my-net.root.id` contiene el ID público del root (`bq…`). Guarda la frase: la necesitas para emitir tokens.",
					},
					{
						title: "Crear el nodo",
						text: "`node init` escribe `node.seed` (la clave secreta del nodo), `node.json` (su configuración), `access.datalog` (los derechos de los grupos) y `app.key`. Este archivo contiene una app key aleatoria. Separa tu red de las demás: solo los nodos con la misma app key pueden hablar entre sí. Mantenla en secreto y dásela a los demás nodos de tu red con `--app-key-file`.",
					},
					{
						title: "Ver node.json y comprobarlo",
						text: "`mode: closed` solo deja entrar a pares con un token válido de uno de los `roots`. `listen` dice dónde escucha el nodo; 127.0.0.1 significa: solo para este equipo. `node check` informa de todos los errores a la vez.",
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
						text: "Por la red, con el ID de par y la dirección del ticket, el token y la app key. En un segundo ordenador de verdad copias allí `app.key`.",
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
				goal: "Un servicio en TypeScript con un método y un stream, al que llamas desde la línea de comandos y que compruebas con una prueba automática.",
				sides: ["Comando alligator", "Tu servicio"],
				notes: [
					"",
					"una llamada, una respuesta",
					"",
					"una source: elementos …",
					"… luego el resultado",
					"",
					"no encaja con el esquema: tu código ni siquiera se ejecuta",
				],
				intro: "Los métodos son funciones sencillas con un nombre, un número y una descripción de sus argumentos. `alligator new service` escribe un programa que arranca un nodo con tus métodos; Node.js ejecuta los archivos TypeScript tal cual, no hace falta ningún paso de compilación.",
				needs: ["El comando `alligator`.", "Node.js 26 o más reciente y la biblioteca de TypeScript."],
				steps: [
					{
						title: "Crear un servicio",
						text: "La carpeta `my-node` contiene ahora el programa (`main.ts`), sus métodos (`methods.ts`), una prueba y, en `node/`, los ajustes del nodo: puerto y derechos.",
					},
					{
						title: "Escribir los métodos",
						text: "Sustituye el contenido de `methods.ts`. `echo` es una llamada: una respuesta por llamada. `count` es una source: envía elementos y luego un resultado. Los ID del 0 al 7 pertenecen al protocolo. `describe` indica a quien llama los argumentos y el resultado; el nodo comprueba cada llamada antes de que se ejecute tu handler. `desc` es un texto, o uno por idioma: quien mira los métodos recibe el de su idioma; si no, el inglés.",
					},
					{
						title: "Arrancar el servicio",
						text: "`alligator dev` trae los paquetes, arranca el servicio y lo vuelve a arrancar tras cada cambio. El nodo ofrece ahora dos métodos propios.",
					},
					{
						title: "Ver los métodos",
						text: "En un segundo terminal en la misma carpeta. `node connect` recuerda el nodo para esta carpeta. `--schema` muestra también argumentos y resultados.",
					},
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
						text: "Sustituye también el contenido de `methods.test.ts`. La prueba arranca un nodo con tus métodos y alguien que llama en un solo proceso, con claves de prueba fijas, y los llama por 127.0.0.1.",
					},
				],
			},
			"methods-go": {
				title: "Métodos en Go",
				summary: "Un nodo en Go con métodos y códigos de error propios, llamado con el comando y probado con go test.",
				goal: "Un programa Go que, como nodo, ofrece dos métodos con un código de error propio, llamados desde la línea de comandos y probados con `go test`.",
				sides: ["Comando alligator", "Tu programa Go"],
				notes: ["", "", "", "tu propio código de error", "", "del esquema, antes de que se ejecute tu handler"],
				intro: "En Go tu programa es el nodo: carga node.json y ofrece una lista de métodos, cada uno un handler que recibe un contexto y la petición.",
				needs: ["El comando `alligator`.", "Go 1.27 o más reciente."],
				steps: [
					{ title: "Crear un proyecto", text: "`go get alligator.is/go` añade la biblioteca (paquete `alligator`)." },
					{ title: "Crear un root y un nodo", text: "Como en el primer nodo: un root y un nodo que confía en él." },
					{
						title: "Escribir el programa",
						text: "`add` y `div` toman dos enteros sin signo; gracias al esquema en `Describe`, el nodo rechaza todo lo demás antes de que se ejecute el handler. `div` devuelve un error propio con código 1000. `RunNode` arranca el nodo desde node.json con tus métodos. `desc` es un texto, o uno por idioma: quien mira los métodos recibe el de su idioma; si no, el inglés.",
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
				goal: "Un programa Rust que, como nodo, ofrece dos métodos con un código de error propio, llamados desde la línea de comandos y probados con `cargo test`.",
				sides: ["Comando alligator", "Tu programa Rust"],
				notes: ["", "", "", "tu propio código de error", "", "del esquema, antes de que se ejecute tu handler"],
				intro: "En Rust tu programa es el nodo: el crate alligator-is (en el código `alligator`) carga node.json y ofrece tus métodos con handlers asíncronos.",
				needs: ["El comando `alligator`.", "Rust 1.101 o más reciente."],
				steps: [
					{
						title: "Crear un proyecto",
						text: "Además de la biblioteca: Tokio para el código asíncrono y Ctrl+C, y `serde_json` para escribir el esquema en JSON.",
					},
					{ title: "Crear un root y un nodo", text: "Como en el primer nodo: un root y un nodo que confía en él." },
					{
						title: "Escribir el programa",
						text: "`add` y `div` toman dos enteros sin signo; gracias al esquema en `describe`, el nodo rechaza todo lo demás antes de que se ejecute el handler. `div` devuelve un error propio con código 1000. `run_node` arranca el nodo desde node.json con tus métodos. `desc` es un texto, o uno por idioma: quien mira los métodos recibe el de su idioma; si no, el inglés.",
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
				goal: "Un método de cada tipo (llamada, notify, source, sink, duplex), y una idea de cómo actúan la cancelación, el tiempo límite y los créditos.",
				sides: ["Comando alligator", "Tu servicio"],
				notes: [
					"notify: sin respuesta",
					"",
					"source: el nodo envía …",
					"… luego el resultado",
					"",
					"sink: envías tú …",
					"… el nodo responde al final",
					"",
					"duplex: envían ambos",
					"",
					"Ctrl+C cancela la llamada",
				],
				intro: "Cada llamada tiene argumentos y un resultado. Un stream envía elementos entre medias: del nodo a ti, de ti al nodo o en ambos sentidos. Los créditos evitan que un emisor rápido inunde a un receptor lento; cada llamada se puede cancelar y tiene un tiempo límite.",
				needs: ["El comando `alligator`.", "Node.js 26 o más reciente y la biblioteca de TypeScript."],
				steps: [
					{
						title: "Ejecutar el ejemplo del repositorio",
						text: "Un programa con un proveedor y alguien que llama, que usa los cinco tipos. El mismo ejemplo existe en Rust (`cargo run --example streams`) y en Go (`go run ./examples/streams` en `go`).",
					},
					{ title: "Crear un servicio", text: "Como en los métodos en TypeScript." },
					{
						title: "Escribir un método de cada tipo",
						text: "Sustituye el contenido de `methods.ts`; la prueba de `methods.test.ts` es de los métodos antiguos, bórrala. `kind` dice qué fluye: una llamada (por defecto), notify (sin respuesta), source (el nodo envía elementos), sink (quien llama envía elementos) o duplex (ambos). `slow` tiene un plazo: `timeoutS: 2`. Lo que un método escribe con `console.log` aparece en el terminal del servicio.",
					},
					{ title: "Arrancar el servicio", text: "`alligator run` lo arranca una vez, sin vigilar los cambios." },
					{
						title: "Llamada y notify",
						text: "En un segundo terminal. Un notify no recibe respuesta; su línea aparece en el terminal 1: `log: hello without reply`.",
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
				summary: "Dar derechos a otro dispositivo con una invitación en vez de copiar tokens, entregarla bien y revocarla.",
				goal: "Un portátil que puede llamar a tu servicio sin que hayas copiado un archivo, una invitación que también funciona detrás de routers a través de un relay, y su revocación.",
				sides: ["Tú (terminal 2)", "Servicio greeter", "Portátil (terminal 3)"],
				notes: [
					"invitación con un código de un solo uso",
					"como texto, código QR o enlace",
					"canjea la invitación",
					"token para el grupo users",
					"permitido por el grupo users",
					"",
				],
				intro: "Una invitación (`ali1…`, también como código QR o enlace `alligator://invite/…`) contiene un código de un solo uso. El dispositivo que la canjea recibe los derechos de los grupos elegidos.",
				needs: ["El comando `alligator`.", "El proyecto `my-stack` de «Primeros pasos» con el servicio `greeter`, en cualquiera de los tres lenguajes."],
				steps: [
					{
						title: "Ver lo que ya está preparado",
						text: "`alligator new service` ya ha escrito ambas cosas: una invitación puede dar el grupo `users`, y los miembros de `users` pueden llamar a todo método que empiece por `greeter.`. Al principio no hay nadie en el grupo. El servicio no necesita un root tuyo: crea el suyo para los tokens que da.",
					},
					{ title: "Arrancar el servicio", text: "`alligator run` compila el servicio y lo arranca una vez; `alligator dev` también vale." },
					{
						title: "Crear una invitación",
						text: "En un segundo terminal. `node connect` recuerda el servicio, así que los siguientes comandos no necesitan `--node`. `--net` pone la app key en la invitación. Se puede canjear una vez en 24 horas; el código solo está en este texto. Entrégala como código QR en la pantalla (`--qr`) o por una app de mensajería con cifrado de extremo a extremo, a un servidor por SSH, no por correo electrónico ni SMS: quien la lea por el camino puede canjearla, y quien la cambie pasa desapercibido. Si quieres admitir tú cada canje, añade `--confirm` y responde en `alligator invite confirm`.",
					},
					{
						title: "Aceptarla en el otro dispositivo",
						text: "En un tercer terminal, en la carpeta que contiene `my-stack`. En un segundo ordenador real funciona igual, en cuanto el servicio escuche en una dirección a la que ese ordenador llegue en vez de 127.0.0.1. `node init --invite` crea un nodo con la app key de la invitación y la canjea. Después, el portátil tiene en `laptop/held/` un token para el grupo `users`; los programas con este nodo lo usan cuando llaman al servicio. Sin `--listen`, este nodo solo llama a otros y no es accesible.",
					},
					{
						title: "Tus propios dispositivos",
						text: "`--device` invita a un dispositivo tuyo: ambos nodos intercambian sus roots de invitaciones y pueden llamar a los grupos del otro. Por eso este recibe una dirección con `--listen`. Al aceptar, con `--device` confirmas que la invitación viene de un dispositivo tuyo. Entrega una invitación así con especial cuidado: el dispositivo puede hacer todo lo que pueden hacer tus otros dispositivos.",
					},
					{
						title: "Detrás de un router: un relay",
						text: "Si el otro dispositivo no llega a tu servicio porque está detrás de un router, ayuda un relay: un nodo en un ordenador con dirección pública a través del cual ambos se conectan. `serve` lo activa. El relay pertenece a la misma red, por eso recibe el archivo `app.key`. Con `guests` también pueden conectarse por poco tiempo los dispositivos sin derecho en el relay; entonces les basta la invitación. Cada conexión de este tipo termina tras 3 minutos o 256 KiB, y el relay transporta entonces también tráfico de desconocidos. Sin `guests` cada dispositivo necesita un token en el relay; si no, al aceptar se indica que el relay no deja pasar invitados.",
					},
					{
						title: "Registrar el servicio",
						text: "El servicio necesita un derecho en el relay, de ahí el token; `tokens put` lo pone en su carpeta `held/`. Tras un reinicio mantiene una conexión con el relay. Después de aceptar, ambos lados buscan una vía directa y entonces ya no necesitan el relay. No funciona detrás de todos los routers: si un dispositivo debe trabajar de forma permanente a través del relay, dale también un token, con `--right node.relay.connect`.",
					},
					{
						title: "Invitar a través del relay",
						text: "Las invitaciones nuevas contienen ahora la dirección del relay. Omite aquí `--net` y `--device`: una invitación tiene como máximo 300 caracteres, y con la app key no queda sitio para esta dirección en el perfil `pq`. Por eso el otro dispositivo recibe la app key con `node init` y acepta después. Para ello necesita el archivo `app.key`; envíalo solo por una vía segura.",
					},
				],
				test: [
					{ title: "Listar las invitaciones", text: "La lista muestra quién canjeó qué invitación." },
					{
						title: "Llamar al servicio desde el portátil",
						text: "En el terminal 3: `--as laptop` llama con la identidad del portátil y el token de `laptop/held/`. El ID de par del servicio es el que aparece arriba tras `from`.",
					},
					{ title: "Revocarla", text: "El token del portátil deja de funcionar enseguida: la misma llamada desde el terminal 3 ahora falla." },
				],
			},
			"several-services": {
				title: "Varios servicios en un proyecto",
				summary: "Permitir que un servicio llame a otro: autorizarlo con un comando, llamarlo por su nombre y retirar el permiso.",
				goal: "Dos servicios de los que exactamente uno puede llamar al otro, por su nombre y con un token que puedes renovar y retirar.",
				sides: ["Tú", "guests", "greeter"],
				notes: ["token: guests puede llamar a greeter.*", "", "por su nombre, con el token", "", "", "", "no en el otro sentido"],
				intro: "Los servicios de un proyecto no pueden llamarse entre sí sin permiso. Autorizas cada pareja con un comando. Si alguien entra en un servicio, solo llega así a los servicios que este podía llamar. Aquí un nuevo servicio `guests` pregunta al `greeter` de «Primeros pasos».",
				needs: [
					"El comando `alligator` y el proyecto `my-stack` de «Primeros pasos» con el servicio `greeter`, en cualquier lenguaje.",
					"Rust 1.101 o posterior para el nuevo servicio. El código para Go y TypeScript está en el paso 6.",
				],
				steps: [
					{
						title: "Crear el segundo servicio",
						text: "`guests` recibe su propia carpeta, su propio puerto y sus propios ajustes.",
					},
					{
						title: "Permitir la llamada",
						text: "Primero el servicio que llama y después el que recibe la llamada. El comando pide la frase de contraseña de la red `dev`. `guests` recibe un token para todos los métodos que empiezan por `greeter.`, y para nada más.",
					},
					{
						title: "Qué ha cambiado",
						text: "`greeter` está ahora en `peers`, en los ajustes de `guests`, con su Peer-ID y su dirección en un solo texto. Por eso en tu código basta el nombre. El token está en la carpeta `held`; nunca acaba en Git.",
					},
					{
						title: "Llamar al otro servicio",
						text: "`named_peer` obtiene el Peer-ID a partir del nombre. `node_call` se conecta si hace falta y llama al método. Ambos necesitan el nodo en ejecución; `main.rs` lo guarda en `NODE`.",
					},
					{
						title: "Iniciar ambos",
						text: "Si `alligator dev` sigue en marcha, detenlo antes con Ctrl+C para que encuentre el nuevo servicio.",
					},
					{
						title: "Lo mismo en Go o TypeScript",
						text: "Si creaste `guests` con `--lang go` o `--lang ts`, este es el código en lugar del paso 4.",
					},
					{
						title: "Renovar el token",
						text: "Un token vale como máximo 90 días. El mismo comando lo sustituye por uno nuevo. Después reinicia `guests`: un servicio lee sus tokens al iniciarse. Sin un token válido, una llamada termina tras unos diez segundos con el código 502.",
					},
					{
						title: "Ver quién puede llamar a quién",
						text: "Para cada red, la lista muestra cada permiso y cuánto dura; desde 14 días antes del final cuenta los días. Debajo están los derechos de los grupos. Al grupo `users` se entra con una invitación. Para esto no hace falta que ningún servicio esté en marcha.",
					},
					{
						title: "En servidores",
						text: "En una red para servidores, cada servicio crea allí su clave, así que tu equipo no la conoce. Inicia ambos servicios en sus servidores; cada uno muestra su Peer-ID. Anótalo una vez, en el caso de `greeter` con la dirección de su servidor. Después de `allow`, copia `node.json` y la carpeta `held` de `networks/prod/guests` al servidor de `guests` y reinícialo. Hemos probado este paso con ambos servicios en un solo equipo, no con dos servidores.",
					},
				],
				test: [
					{
						title: "Llamar",
						text: "En un segundo terminal, en la carpeta `my-stack`: `guests` pregunta a `greeter` y añade sus propias palabras.",
					},
					{
						title: "Todo lo demás sigue prohibido",
						text: "`--as` llama con la clave y los tokens de un servicio. `guests` puede llamar a los métodos de `greeter`, pero no a su administración. El Peer-ID es el de `greeter`, que muestra `alligator dev`.",
					},
					{
						title: "No en la otra dirección",
						text: "`greeter` no ha recibido permiso para llamar a `guests`. Aquí el Peer-ID es el de `guests`.",
					},
					{
						title: "Retirar el permiso",
						text: "`deny` revoca todos los tokens que ha tenido este permiso, también los renovados y sus copias, y quita el nombre de los ajustes de `guests`. El método `guests.welcome` falla ahora: primero con 403 y, en cuanto `alligator dev` ha reiniciado `guests`, con 500, porque ya no conoce el nombre. No es una prohibición permanente: los derechos de otros tokens y de invitaciones se mantienen. Con `alligator allow guests greeter` lo permites de nuevo. Para servicios en servidores, `deny` indica qué archivos hay que copiar y adónde; hasta entonces, los tokens antiguos siguen valiendo allí.",
					},
				],
			},
			docker: {
				title: "Un servicio en Docker",
				summary: "Crear un servicio como contenedor, iniciarlo y permitir que otro equipo lo llame.",
				goal: "Un servicio como contenedor Docker cuya clave queda fuera de la imagen, y otro equipo que puede llamar exactamente a sus métodos.",
				sides: ["Root prod", "Llamante", "Contenedor greeter"],
				notes: ["puede llamar a greeter.*, 90 días como máximo", "por el puerto 4100", "", "", "no está en el token"],
				intro: "Para funcionar, un servicio necesita dos cosas: su programa y la carpeta con sus ajustes. El programa va en una imagen de Docker; la carpeta se monta desde fuera. Así nunca hay una clave en la imagen y puedes usar la misma imagen en cada red.",
				needs: [
					"El comando `alligator` y Docker.",
					"El proyecto `my-stack` de «Primeros pasos» con el servicio `greeter`, iniciado al menos una vez con `alligator dev`. Así se crea el archivo con las versiones exactas de los paquetes que necesita el Dockerfile.",
				],
				steps: [
					{
						title: "Crear una red para el servidor",
						text: "La red `dev` es solo para tu equipo. Para el uso real creas otra, con su propio root y su propia frase de contraseña. Tu servicio recibe en ella enseguida sus ajustes; allí escucha en todas las direcciones y no solo en 127.0.0.1. La app key de la red es aleatoria y está en `app.key`. Git no guarda este archivo: haz una copia de seguridad junto con el root.",
					},
					{
						title: "Crear la imagen",
						text: "`alligator new service` ya ha escrito el `Dockerfile`. Compila en un primer contenedor y pone en la imagen solo el programa terminado. Por eso tu servidor no necesita ni Rust ni Go.",
					},
					{
						title: "Iniciar el contenedor",
						text: "`-v` monta la carpeta con los ajustes como `/node`. En el primer inicio, el servicio crea allí su clave. Conserva esta carpeta: sin ella, el servicio tendría un nuevo Peer-ID en el próximo inicio. En Linux, el usuario 1000 debe poder escribir en ella; si tu número de usuario es otro, ejecuta antes `sudo chown -R 1000 networks/prod/greeter`.",
					},
					{
						title: "Dar una identidad al otro equipo",
						text: "Todavía nadie puede llamar al servicio. Primero, quien llama muestra quién es. Aquí hacemos su papel en un segundo terminal, en una carpeta fuera del proyecto.",
					},
					{
						title: "Darle un derecho",
						text: "Este token permite exactamente a este cliente todos los métodos que empiezan por `greeter.`, y nada más. Vale 90 días como máximo. Se firma con el root de la red `prod`; el comando pide su frase de contraseña.",
					},
					{
						title: "Conectar",
						text: "Copia `greeter.token` y `networks/prod/app.key` en la carpeta de quien llama. El Peer-ID está en la salida del contenedor. `node connect` lo recuerda todo; después basta con el nombre del método.",
					},
					{
						title: "Con Docker Compose",
						text: "En lugar de comandos largos, lo describes todo en un archivo junto a `project.json`. Los demás servicios simplemente se añaden, cada uno con su puerto y su carpeta.",
					},
					{
						title: "En el servidor real",
						text: "Allí llevas la imagen (por ejemplo, mediante un registro) y la carpeta `networks/prod/greeter`, que también contiene la app key. Abre el puerto 4100 en el cortafuegos y conéctate a la dirección del servidor en lugar de 127.0.0.1. El root se queda contigo.",
					},
				],
				test: [
					{
						title: "Llamar",
						text: "El método permitido responde; el servicio rechaza cualquier otro.",
					},
					{
						title: "Reiniciar",
						text: "El Peer-ID sigue siendo el mismo, porque la clave está en la carpeta.",
					},
					{
						title: "Detener",
						text: "El servicio cierra sus conexiones y termina en menos de un segundo.",
					},
				],
			},
			kubernetes: {
				title: "Varias instancias en Kubernetes",
				summary: "Usar un servicio varias veces detrás de una sola dirección y escalarlo automáticamente.",
				goal: "Un servicio en varias instancias detrás de una dirección, que crece con la carga y recibe una versión nueva sin interrupciones.",
				sides: ["Llamante", "Balanceador", "Instancia 1", "Instancia 2"],
				notes: ["una dirección, un ID de par", "", "siguiente conexión", "puede llegar a otra instancia", "misma clave, misma respuesta"],
				intro: "Todas las instancias comparten una clave. Desde fuera son, por tanto, un único nodo con un Peer-ID y una dirección, y Kubernetes puede iniciar y detener instancias como quiera. Esto va bien para servicios que no guardan nada, por ejemplo para convertir o calcular.",
				needs: [
					"El tutorial «Un servicio en Docker»: la red `prod`, la clave en `networks/prod/greeter` y la carpeta de quien llama con el token y la app key.",
					"Un clúster de Kubernetes de la versión 1.30 o posterior y `kubectl`. Para probar basta con el clúster de Docker Desktop.",
				],
				steps: [
					{
						title: "Subir los límites por IP",
						text: "Un nodo limita cuánto llega de una sola dirección IP. Detrás de Kubernetes suele ver a todos los clientes con la misma dirección y cerraría la puerta tras unas pocas llamadas. Por eso, añade `limits`; los valores son un comienzo, adáptalos a tu carga. `closeWaitS` fija cuántos segundos le quedan a una llamada en curso cuando Kubernetes detiene una instancia; sin esta entrada son dos.",
					},
					{
						title: "Crear la imagen",
						text: "Un clúster real toma la imagen de un registro: dale entonces un nombre como `registry.example.com/greeter:1`, súbela con `docker push` y escribe ese nombre en `greeter.yaml`.",
					},
					{
						title: "Guardar los ajustes y la clave",
						text: "El secret contiene `node.json`, `access.datalog`, `app.key` y `node.seed`. Si más tarde cambias un archivo, vuelve a crearlo y reinicia las instancias con `kubectl rollout restart deployment/greeter`. El segundo secret todavía está vacío: más tarde irán ahí los tokens revocados.",
					},
					{
						title: "Escribir la descripción",
						text: "Dos instancias con un balanceador de carga delante. El pequeño contenedor inicial copia los ajustes, porque el nodo escribe en su carpeta y un secret es de solo lectura. `preStop` espera ocho segundos antes de detenerse para que no se pierda ninguna llamada. `terminationGracePeriodSeconds` debe ser mayor que esos ocho segundos y `closeWaitS` juntos; si no, Kubernetes termina la instancia en mitad de una llamada.",
					},
					{
						title: "Iniciar",
						text: "La dirección para quienes llaman está en `EXTERNAL-IP`. En Docker Desktop usa 127.0.0.1.",
					},
					{
						title: "Escalar automáticamente",
						text: "Kubernetes inicia más instancias cuando la CPU supera el 70 % de media, aquí diez como máximo. Tu clúster necesita para ello el Metrics Server. Este archivo solo lo hemos hecho comprobar por el clúster, no lo hemos probado con carga.",
					},
					{
						title: "Publicar una versión nueva",
						text: "Kubernetes sustituye las instancias una tras otra y el servicio sigue accesible.",
					},
					{
						title: "Revocar un token",
						text: "Por ejemplo, cuando se pierde un ordenador con un token. El comando escribe todas las revocaciones de tu root en la carpeta de `greeter`; de ahí pasan al secret y, tras el reinicio, cada instancia las conoce, también las futuras. `alligator node revocations put` no basta aquí: solo llega a una instancia, y su carpeta está vacía después de un reinicio. Si solo te queda el ID de revocación de `alligator token show`, indícalo en lugar del archivo. En un secret caben casi 300 revocaciones.",
					},
					{
						title: "Cada instancia con su propia clave",
						text: "Si las instancias deben llamarse entre sí o guardar datos propios, usa este StatefulSet en lugar de `greeter.yaml`. Cada instancia crea su propia clave en el primer inicio y la guarda en su volumen. `dht` activa la DHT, una agenda común de las instancias: así se encuentran por el Peer-ID, aunque cambie su IP. El nombre `greeter-peers` les da los primeros contactos.",
					},
					{
						title: "Iniciar las instancias",
						text: "No pongas `node.seed` en este secret; si no, todas tendrían la misma clave. `app.key` sí va en él, porque todas están en la misma red. Las revocaciones vienen del mismo secret de antes; después de un cambio, reinicia con `kubectl rollout restart statefulset/greeter-peers`. Para saber si una instancia está lista comprueba solo el puerto, no la DHT, y deja `publishNotReadyAddresses: true` y `podManagementPolicy: Parallel`: si no, las instancias se esperan unas a otras en el primer inicio, en el peor de los casos para siempre. Con un token para `admin.`, `alligator node dht lookup <peer-id>` te muestra qué dirección indica la DHT.",
					},
					{
						title: "Conviene saber",
						text: "Una conexión se queda en su instancia; solo se reparte la siguiente. Las invitaciones, las revocaciones y los cambios con `alligator node …` valen solo en la instancia que los recibe: usa aquí tokens del root y cambia los archivos. Si cada instancia necesita sus propios datos, usa el StatefulSet de arriba; cada una tiene entonces su propia clave y su propio Peer-ID. Lo mismo vale si tu servicio llama a otros nodos: dos clientes con la misma clave se desplazan allí mutuamente y hay llamadas que fallan.",
					},
				],
				test: [
					{
						title: "Llamar",
						text: "Con el token y la app key del tutorial de Docker. El Peer-ID es el mismo que allí.",
					},
					{
						title: "Escalar a mano",
						text: "Las cuatro instancias responden en la misma dirección. Si el escalado automático está activo, después vuelve a cambiar el número.",
					},
					{
						title: "Limpiar",
						text: "Así desaparecen las instancias, la dirección y los secrets. La clave en `networks/prod/greeter` se queda.",
					},
					{
						title: "Quitar el StatefulSet",
						text: "Solo hace falta si lo has iniciado. Los volúmenes se borran aparte, y con ellos desaparecen las claves de las instancias.",
					},
				],
			},
			privacy: {
				title: "Protección de datos: plazos, solicitudes de acceso, borrado",
				summary: "Ver qué anota un nodo sobre otros, ajustar los plazos, responder a una solicitud de acceso y borrar.",
				goal: "Un nodo cuyo registro dura lo que necesitas, y los dos comandos para el día en que alguien pregunte por sus datos.",
				sides: ["Tú, en el ordenador del nodo", "Nodo", "Segundo dispositivo"],
				notes: ["nuevos plazos, desde el próximo inicio", "", "todo sobre este ID de par", "borrar lo que no tiene que quedar", "", "lo mismo a través de la red", "solo en el propio nodo"],
				intro: "Un nodo lleva un registro de auditoría: llamadas rechazadas, tokens no válidos, conexiones rechazadas y errores. Contiene seudónimos en lugar de ID de par, a veces una dirección IP, nunca el contenido de una llamada. También eso pueden ser datos sobre personas. Aquí ves qué anota el nodo, cuánto tiempo queda y cómo respondes cuando alguien pide sus datos o que se borren.",
				needs: ["El tutorial «Tu primer nodo»: el nodo de `first-node` está en marcha en el terminal 1 y el segundo dispositivo ya lo ha llamado."],
				steps: [
					{
						title: "Ver qué hay en el registro",
						text: "Cada línea: hora, tipo, seudónimo del par y de qué se trataba. La dirección IP solo aparece en las conexiones. El registro está en `audit/` junto a node.json; el nodo trunca las direcciones IP a los 7 días y borra las entradas a los 30. En la aplicación encuentras lo mismo en «Registro».",
					},
					{
						title: "Ajustar los plazos",
						text: "Si necesitas otros, indícalos en días: `log.keepDays` (de 1 a 730) para la entrada entera, `log.ipDays` (de 0 a 730, como mucho lo mismo que `keepDays`) para la dirección IP completa; 0 la trunca ya al escribirla. Después reinicia el nodo en el terminal 1. Conservar más tiempo significa más datos sobre otros: para más de 30 días necesitas un motivo (RGPD, LPD). Los plazos más cortos borran en el próximo inicio lo que sea más antiguo; los más largos no recuperan nada. En la aplicación son dos deslizadores en los ajustes del nodo.",
					},
					{
						title: "Responder a una solicitud de acceso",
						text: "Si alguien pregunta qué tienes sobre él, necesitas su ID de par. El comando muestra en JSON todo lo que este nodo ha guardado al respecto: entradas del registro, tokens, claves, invitaciones, direcciones y conexiones abiertas. Si son varios nodos, pregunta uno por uno.",
					},
					{
						title: "Borrar",
						text: "`deleted` cuenta lo que ya no está, `retained` lo que queda. Las entradas del registro quedan hasta el final de su plazo, porque sirven a la seguridad; `log-until` dice cuándo se va la última (milisegundos desde 1970). Con el token también desaparece el acceso, hasta que el dispositivo lo presente de nuevo. Si ya no debe poder hacerlo, revoca el token.",
					},
					{
						title: "Anotar los accesos, solo si tienes que hacerlo",
						text: "Por defecto el nodo no anota quién estaba conectado ni qué se llamó. Si tienes que poder demostrarlo, por ejemplo con datos de salud, lo activas con `log.access` y reinicias el nodo. `open` es una conexión, `call` una llamada con el nombre del método, nunca su contenido. Las dos líneas con `local` y `admin.log` eres tú. Son muchos más datos sobre otros: di a la gente que lo haces. Para estas entradas valen los mismos plazos, y nunca desplazan a las llamadas rechazadas. Con `log.access=false` lo desactivas; en la aplicación es un interruptor debajo de los dos deslizadores.",
					},
					{
						title: "Un resumen para tu registro",
						text: "Muchas empresas tienen que anotar qué datos tratan y para qué (art. 30 RGPD, art. 12 LPD). `alligator privacy report` te da la base: por cada nodo, qué guarda, dónde, cuánto tiempo y quién lo recibe. El comando solo lee node.json, el nodo no tiene que estar en marcha; en un proyecto toma todos los nodos. La finalidad, la base jurídica y el responsable solo los conoces tú: al principio hay líneas para completar. Las claves, los tokens y los ID de par no aparecen nunca. Con `--json` lo pueden leer los programas.",
					},
				],
				test: [
					{
						title: "A través de la red no funciona",
						text: "De lo contrario, quien tome el control de un nodo a distancia podría hacer borrar sus huellas con un plazo corto. Pruébalo: el nodo permite la administración a distancia, el segundo dispositivo incluso tiene el derecho, y aun así el nodo rechaza nuevos plazos. Entre medias, reinícialo en el terminal 1.",
					},
					{
						title: "El intento está en el registro",
						text: "Después vuelves a desactivar la administración a distancia.",
					},
				],
			},
			performance: {
				title: "Mediciones: Alligator y HTTPS",
				summary: "Las mismas llamadas con Alligator y con HTTPS, medidas en el mismo ordenador.",
				goal: "Las mediciones de Alligator y HTTPS lado a lado, y el programa con el que las tomas en tu ordenador.",
				sides: ["Quien llama", "Nodo", "Servidor HTTPS"],
				notes: ["un texto corto de ida", "… y de vuelta", "", "lo mismo con HTTPS", ""],
				intro: "¿Cuántas llamadas aguanta un nodo? Un programa del repositorio lo mide y hace las mismas llamadas también con HTTPS, para poder situar los números. Solo se compara la llamada en sí, por una conexión directa y cifrada. Encontrar otros nodos y pasar por routers o por un relay no forman parte de ello.",
				needs: ["Para medir tú mismo: Rust 1.101 y Go 1.27 o más recientes."],
				charts: [
					{ title: "Una llamada tras otra", text: "Llamadas por segundo. Cada una sale después de la respuesta a la anterior.", unit: "/s" },
					{ title: "64 llamadas a la vez", text: "Llamadas por segundo. Alligator y HTTP/2 usan para ello una conexión, HTTP/1.1 abre 64.", unit: "/s" },
					{ title: "Tiempo de respuesta con 64 llamadas a la vez", text: "Milisegundos, menos es más rápido. Primer valor: la mitad de las respuestas llegó en este tiempo. Segundo: 99 de 100.", unit: " ms" },
					{ title: "Velocidad de transferencia", text: "Cuántos datos pasan por segundo por una conexión, en trozos de 60 KiB. Con Alligator es un stream.", unit: " MB/s" },
					{ title: "Conexión nueva con una llamada", text: "Milisegundos, menos es más rápido. Con Alligator (perfil `pq`) ambos lados se comprueban entre sí, con HTTPS solo quien llama comprueba el servidor.", unit: " ms" },
				],
				steps: [
					{ title: "Medir todo", text: "Descarga el repositorio. El programa compila primero lo que necesita y luego mide durante unos 12 minutos. Cada medición se hace tres veces, cuenta el valor mediano. No dejes nada pesado en marcha. Tus valores serán distintos: dependen del ordenador." },
					{ title: "Medir solo una parte", text: "`--only` elige los lenguajes, `https` añade HTTPS. `--what` elige la medición: `one`, `many`, `data` o `dial`." },
				],
				test: [
					{ title: "Una prueba rápida", text: "Con `--quick` cada medición se hace una sola vez y brevemente. Muestra que todo funciona; los valores no cuentan." },
				],
			},
			"load-balancing": {
				title: "Balanceo de carga",
				summary: "Tres nodos ofrecen el mismo método; las llamadas van al que tiene más espacio, a un grupo o a una zona.",
				goal: "Tres nodos con el mismo método, y llamadas que van al menos ocupado, se limitan a una zona y sobreviven a la caída de un nodo.",
				sides: ["Llamante", "a", "b", "c"],
				notes: ["a tiene más espacio", "", "con --group zone:de: solo c", "", "a se cae", "b toma el relevo", ""],
				intro: "Los nodos pueden informar de lo ocupados que están. Una llamada que podrían atender varios nodos va entonces al que tiene más espacio. Puedes decir qué necesita la llamada, por ejemplo una GPU, y limitarla a un grupo de nodos, por ejemplo una zona como `zone:ch`.",
				needs: ["El comando `alligator`.", "Node.js 26 o más reciente y la biblioteca de TypeScript."],
				steps: [
					{
						title: "Crear un servicio y un root",
						text: "El programa que escribe `alligator new service` arranca un nodo. Aquí se ejecuta tres veces, cada vez con otros ajustes; la carpeta preparada `node` queda sin usar.",
					},
					{ title: "Crear tres nodos", text: "Mismo root, una carpeta y un puerto cada uno. El primer nodo crea una app key aleatoria; los demás la reciben de su archivo `a/app.key`." },
					{
						title: "Activar los informes de carga",
						text: "Añade `\"load\": true` en `a/node.json`, `b/node.json` y `c/node.json`. Sin eso, un nodo no informa de nada.",
					},
					{
						title: "Escribir el método",
						text: "Sustituye el contenido de `methods.ts`. El método es el mismo en cada nodo; responde con el nombre de la carpeta de su nodo.",
					},
					{
						title: "Arrancar los tres nodos",
						text: "Un terminal cada uno, todos en la carpeta `lb`. `alligator run` arranca un servicio con la única carpeta que contiene sus ajustes. Para varios nodos, arranca tú el programa y dale la ruta de cada `node.json`.",
					},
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
						text: "`must` dice lo que un nodo debe tener, `should` lo que sería mejor e `important` lo que más cuenta al comparar. Aquí ningún nodo tiene GPU, así que no hay ningún proveedor (503).",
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
			"port-forwarding": {
				title: "Reenviar puertos: SSH y otros programas",
				summary: "Llegar a través de un nodo a un programa que no conoce Alligator: SSH, una base de datos, un servidor web en la red de casa.",
				goal: "Un inicio de sesión SSH que pasa por tu nodo, sin que el puerto de SSH esté abierto en la red, y un token que no sirve para nada más.",
				sides: ["Cliente SSH", "Segundo dispositivo", "Nodo", "Servidor SSH"],
				notes: ["solo en este equipo", "con el token para «ssh»", "el nodo se conecta", "los bytes de SSH", "", "otro destino", "no está en el token: rechazado"],
				intro: "Un nodo puede llevar a sus pares a programas que funcionan en su equipo o en su red. Les da un nombre en node.json; todo lo demás queda cerrado, porque quien llama solo indica el nombre, nunca una dirección. La conexión está cifrada, pasa también a través de routers y por un relay, y cada una necesita el derecho correspondiente. El ejemplo usa SSH; con una base de datos o un servidor web funciona igual. Solo funciona con TCP.",
				needs: ["El tutorial «Tu primer nodo»: la carpeta `first-node` con el nodo y el segundo dispositivo en `device-b`.", "El comando en una versión posterior a `2.0.0-alpha.1`. El que viene con la aplicación `0.1.0` (releases en GitHub) es lo bastante reciente; si no, compílalo desde el repositorio: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.", "Un servidor SSH en el equipo del nodo. Si no tienes, usa otro programa con un puerto TCP."],
				steps: [
					{
						title: "Indicar el destino",
						text: "Detén el nodo, añade `forward` en `node.json` y vuelve a arrancarlo. El nombre lo eliges tú, el destino es `<host>:<port>`. La nota de `node check` es importante: el servidor SSH solo ve tu nodo, no el dispositivo que hay detrás. Aun así, SSH pide una clave o una contraseña. Algunas bases de datos no lo hacen cuando vienes de 127.0.0.1; entonces solo las protege el token.",
					},
					{
						title: "Un token solo para este destino",
						text: "`--forward ssh` permite este reenvío y nada más, tampoco otro método del nodo. Si son varios destinos, indícalos con varios `--forward`.",
					},
					{
						title: "Recordar el nodo",
						text: "Con `node connect`, el segundo dispositivo recuerda la dirección, el token y la app key en su carpeta. Allí los demás comandos ya no necesitan esos datos.",
					},
					{
						title: "A través de un puerto",
						text: "El comando escucha en el puerto 2222, solo en este equipo, y lleva cada conexión al destino. Mientras está en marcha, cualquier programa de este equipo puede usar el puerto. Con otra dirección, por ejemplo `--listen 0.0.0.0:2222`, también pueden hacerlo otros equipos, con tu derecho; el comando te avisa de ello.",
					},
					{
						title: "O sin puerto, solo para SSH",
						text: "SSH puede llevar su conexión a través de un comando. Entonces no hay ningún puerto abierto en tu equipo y basta con `ssh home`; `scp`, `sftp` y `git` funcionan igual. En lugar de `<path>` pon la ruta completa, en Windows con `/` en vez de `\\`.",
					},
				],
				test: [
					{ title: "Otro destino se rechaza", text: "El token solo vale para `ssh`. El dispositivo no se entera de qué otros destinos tiene el nodo. El rechazo está en el registro de auditoría del nodo." },
					{
						title: "Revocar también termina lo que está en curso",
						text: "Deja abierta una sesión SSH y revoca el token. El nodo la termina en unos dos segundos. Lo mismo ocurre cuando el token caduca.",
					},
				],
			},
			quic: {
				title: "QUIC junto a TCP",
				summary: "Hacer que un nodo sea accesible también por QUIC y ver por dónde va una conexión.",
				goal: "Un nodo accesible en el mismo puerto por TCP y por QUIC, y una llamada que toma QUIC y pasa a TCP donde UDP no llega.",
				sides: ["Segundo dispositivo", "Nodo"],
				notes: ["primero QUIC", "", "", "", "aquí no responde nadie", "tras 250 ms también TCP", "", ""],
				intro: "QUIC entrega los datos de forma fiable como TCP, pero va sobre UDP. Cada llamada tiene su propio flujo: si se pierde un paquete, solo espera la llamada a la que pertenece. Con TCP esperan todas. Activas QUIC con una segunda dirección en node.json; los métodos, los tokens y el cifrado siguen siendo los mismos. Lo saben hacer los nodos en Rust y Go, el comando `alligator` y la app. Node.js y los navegadores se saltan la dirección y toman TCP o WebSocket.",
				needs: [
					"El tutorial «Tu primer nodo»: la carpeta `first-node` con el nodo y el segundo dispositivo en `device-b`.",
					"El comando en una versión posterior a `2.0.0-alpha.1`. Hasta que salga, compílalo desde el repositorio: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`. Para eso Rust necesita un compilador de C.",
				],
				panels: "Paquetes perdidos:",
				charts: [
					{ title: "Una llamada tras otra", text: "Milisegundos, menos es más rápido. Primer valor: la mitad de las respuestas llegó en ese tiempo. Segundo: 99 de cada 100. Para todas las mediciones de aquí, dos nodos funcionan en Linux en el mismo ordenador; un paquete tarda 20 ms en ir y volver, y en cada sentido se pierde la parte elegida arriba.", unit: " ms" },
					{ title: "Tiempo de respuesta con 200 llamadas por segundo", text: "Milisegundos como arriba. Cada llamada empieza a su hora, aunque las anteriores aún esperen respuesta.", unit: " ms" },
					{ title: "64 llamadas a la vez", text: "Milisegundos como arriba, por una conexión. Sin retardo, en el mismo ordenador, cuenta el trabajo del nodo: allí Rust atiende 129 000 llamadas por segundo por TCP y 30 000 por QUIC, Go 96 000 y 31 000.", unit: " ms" },
					{ title: "Caudal", text: "Cuántos datos pasan por un stream por segundo, en trozos de 60 KiB.", unit: " MB/s" },
					{ title: "Conexión nueva con una llamada", text: "Milisegundos; la mitad fue así de rápida. Incluye todo el handshake (perfil `pq`).", unit: " ms" },
				],
				steps: [
					{ title: "Añadir la segunda dirección", text: "Detén el nodo, completa `listen` en `node.json` y vuelve a iniciarlo. `/udp/4100/quic-v1` significa QUIC en el puerto UDP 4100. El número puede ser el mismo que en TCP. Deja la dirección TCP, para quienes no saben usar QUIC o están en una red que bloquea UDP." },
					{ title: "Crear el ticket de nuevo", text: "Un ticket nombra las direcciones que tenía el nodo al crearlo. El nuevo nombra las dos. Quien busca el nodo solo por su Peer-ID encuentra ambas direcciones en la DHT; la búsqueda en la LAN (mDNS) solo da la de TCP." },
					{ title: "Ver quién se conecta", text: "`node peers --live` muestra cada conexión cuando se abre o se cierra. El final de la línea dice por dónde va: `over=quic`, `over=tcp` u `over=ws`. Tu propio comando habla con el nodo en el mismo ordenador y aparece como `local`. Déjalo en marcha." },
					{ title: "Llamar al nodo", text: "El segundo dispositivo tiene ahora dos direcciones y empieza por QUIC. Si allí no responde nadie durante 250 ms, prueba también TCP; se queda la conexión que esté lista primero. Las dos últimas líneas aparecen en el terminal 2." },
					{ title: "En un servidor", text: "Con `0.0.0.0` el nodo acepta conexiones de la red. El cortafuegos tiene que dejar pasar entonces el puerto 4100 para TCP y para UDP; con Docker publicas los dos: `-p 4100:4100 -p 4100:4100/udp`. Si en Linux un nodo en Go avisa de que su búfer de recepción es pequeño, funciona igualmente; la dirección del mensaje dice cómo agrandarlo. Si un nodo no debe conectarse nunca a otros por QUIC, su node.json contiene `\"connect\": { \"quic\": false }`." },
				],
				test: [
					{ title: "Sin UDP va por TCP", text: "Para QUIC la llamada recibe un puerto en el que nadie escucha, como detrás de un cortafuegos que bloquea UDP. Tarda un cuarto de segundo más, y el terminal 2 muestra `over=tcp`." },
				],
			},
			"network-key": {
				title: "Renovar la clave de la red",
				summary: "Alguien se ha ido o un dispositivo ha desaparecido: dar a la red una clave nueva que se reparte sola.",
				goal: "Una red con una clave nueva en la que un servicio excluido ya no llega a nadie, mientras todos los demás siguen sin interrupción.",
				sides: ["Tú", "greeter", "guests"],
				notes: ["archivo nuevo junto a node.json", "en cuanto ambos están conectados", "la clave nueva: guests tiene un token válido", "", "guests está excluido", "ya no hay respuesta"],
				intro: "Todos los nodos de una red tienen la misma app key. Quien la conoce los encuentra y ve cuándo funcionan. Con ella no puede llamar a nada; para eso hace falta un token. Cuando una persona o un dispositivo se va, tampoco debe poder encontrar ya los nodos: le das a la red una clave nueva. Vale a los 7 días y hasta entonces pasa de nodo en nodo, a todos los que tienen un token válido. Los excluidos no la reciben.",
				needs: [
					"El tutorial «Varios servicios en un proyecto»: el proyecto `my-stack` con `greeter` y `guests`; `alligator dev` está en marcha en el terminal 1.",
					"El comando en una versión posterior a `2.0.0-alpha.1`. Hasta que salga, compílalo desde el repositorio: `cargo install --git https://github.com/alligator-is/alligator alligator-is-cli`.",
				],
				steps: [
					{
						title: "Ver qué vale",
						text: "El nodo en marcha dice desde cuándo vale su clave, quién puede renovarla y quién está excluido. La clave misma no la muestra nunca.",
					},
					{
						title: "Crear una clave nueva",
						text: "El comando pide la frase de contraseña de la red, porque la renovación se firma con el root. Durante 7 días no cambia nada. Un dispositivo que estuvo apagado más tiempo todavía entra con la clave antigua hasta 90 días después del cambio y recoge entonces la nueva.",
					},
					{
						title: "Excluir a alguien",
						text: "En lugar de un servicio también vale un ID de par. En cuanto los nodos lo saben, cierran la conexión y no aceptan ninguna más. El excluido aún puede encontrarlos hasta que valga la clave nueva. Si han robado algo, añade `--fast`: entonces vale al cabo de una hora. Quien esté apagado en ese momento solo encuentra después a los demás por direcciones que conoce. Con `--readmit` vuelves a admitir a alguien. Una exclusión se mantiene aunque más tarde excluyas a quien la decidió; por eso, después de un robo, mira la lista y vuelve a admitir a quienes haya excluido el ladrón.",
					},
					{
						title: "En servidores",
						text: "Un servidor no está en tu equipo, así que copias allí el archivo. Basta con uno si está conectado a los demás: les pasa la clave, sin reiniciar. En Kubernetes, `renewals.key` también va en el secret. Lo que una instancia sabe después por las demás lo olvida al reiniciarse y vuelve a preguntarlo.",
					},
					{
						title: "Nodos de personas, sin proyecto",
						text: "Donde alguien deja entrar a otros con invitaciones, la red no tiene root. Allí renueva la clave el nodo que invita: con `node key`, o en la aplicación en «Acceso», «Clave de la red». Si das por perdido un dispositivo tuyo, lo hace por sí solo, y la clave nueva vale al cabo de una hora. Hazlo rápido y en cada uno de tus dispositivos: hasta entonces, un ladrón puede hacer con él todo lo que puedes hacer tú, también excluir tus otros dispositivos. Si ya lo ha hecho con uno de tus invitados, este necesita una invitación nueva y una carpeta nueva.",
					},
				],
				test: [
					{
						title: "El excluido ya no entra",
						text: "Su token todavía vale, pero ya falla la propia conexión. No se entera del motivo.",
					},
					{
						title: "Volver a admitir",
						text: "Esto también crea una clave nueva. `guests` necesita un token de todos modos; el suyo todavía vale.",
					},
				],
			},
			browser: {
				title: "En el navegador por WebSocket",
				summary: "Una página web estática se conecta a un nodo y llama a sus métodos, streams incluidos.",
				goal: "Una página web que se conecta a tu nodo por WebSocket, llama a sus métodos y cancela un stream, sin ver nunca una clave de root.",
				sides: ["Servidor web", "Página en el navegador", "Nodo"],
				notes: ["solo la página, ninguna clave", "con ticket y token", "", "", "", "", "Cancel lo detiene"],
				intro: "La biblioteca de TypeScript también funciona en navegadores. Una página se conecta por WebSocket con un ticket y un token; nunca guarda una clave de root. Si la página se sirve por https, el nodo también tiene que ser accesible de forma cifrada: en una dirección con `/tls/ws` o detrás de un proxy inverso con TLS.",
				needs: ["El comando `alligator`.", "Node.js 26 o más reciente, git, Python (u otro servidor web estático) y un navegador."],
				steps: [
					{
						title: "Construir la biblioteca y la página",
						text: "La biblioteca se convierte en JavaScript sencillo sin bundler; la página es el ejemplo del repositorio.",
					},
					{
						title: "Crear el nodo",
						text: "Un servicio en su propia carpeta, para que el servidor web nunca sirva `node.seed` ni el root. Los métodos vienen del ejemplo del repositorio. `my-net` es la app key que ya está puesta en la página. El comando avisa de que se puede adivinar; para probar en tu ordenador basta.",
					},
					{
						title: "Poner root, direcciones y origen",
						text: "En `web-node/node/node.json`: `roots` recibe el ID que acaba de mostrar `root init`. `listen` recibe dos direcciones, la que lleva `/ws` es para navegadores. `ws.origins` permite la página; sin eso, el nodo rechaza todo navegador.",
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
