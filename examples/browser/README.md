# Alligator im Browser

Eine statische Seite, die sich mit Ticket und Token über WebSocket an einen Knoten verbindet,
`$describe` zeigt und Methoden aufruft, auch Streams (SPEC 3.1, PLANUNG WS.8). Die Bibliothek
ist `js/src/browser.ts`; sie wird ohne Bundler nur durch Entfernen der Typen zu `.js`.

## Ablauf

1. Bibliothek erzeugen (im Ordner `js`):

   ```
   npm run build
   npm run build:browser -- --out ../examples/browser/lib
   ```

   `npm run build` übersetzt das npm-Paket nach `js/dist/`; das braucht der Service in
   Schritt 2. `build:browser` legt `lib/alligator/*.js`, die gebrauchten Dateien der
   `@noble`-Pakete unter `lib/vendor/` und `lib/importmap.json` an. Die Import-Map steht in
   `index.html` schon inline (Browser laden sie nicht aus einer Datei); `lib/` wird nicht
   eingecheckt.

2. Knoten in einem eigenen Ordner außerhalb des Repositorys anlegen, nie im Ordner der Seite
   (sonst liefert der Webserver `node.seed` und den Root mit aus). `/pfad/zu/alligator` ist der
   Ordner des Repositorys:

   ```
   alligator new service web-node --lang ts --lib /pfad/zu/alligator --app-key my-net
   cp /pfad/zu/alligator/examples/browser/methods.ts web-node/
   cd web-node
   alligator root init --file my-net.root
   ```

   `my-net` steht in der Seite schon als App-Key. Der Befehl warnt, dass man ihn erraten kann; zum
   Ausprobieren auf dem eigenen Rechner genügt er.

   In `node/node.json` den Root eintragen (die ID, die `root init` gezeigt hat), eine
   WebSocket-Adresse dazu und den Origin der Seite; ohne ihn lehnt der Knoten jeden Browser ab
   (leer = kein Browser, 11.4):

   ```json
   "roots": ["bq…"],
   "listen": ["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/tcp/4101/ws"],
   "ws": { "origins": ["http://localhost:8080"] }
   ```

   Starten mit den Beispielmethoden `echo` und `count` (Source mit einem Item alle 100 ms):

   ```
   alligator run
   ```

3. Seite ausliefern, z. B. `python -m http.server 8080 --bind 127.0.0.1` in diesem Ordner, und
   genau `http://localhost:8080/` öffnen (`http://127.0.0.1:8080/` ist ein anderer Origin und
   wird abgelehnt). Die Seite zeigt ihre Peer-ID.

4. Ticket und Token erzeugen (im Ordner `web-node`) und in die Seite kopieren:

   ```
   alligator ticket create node/node.json --addr /ip4/127.0.0.1/tcp/4101/ws
   alligator token issue <peer-id der Seite> --right echo --right count --expires 1d --file my-net.root
   ```

   Danach „Connect“, Methode wählen, Argumente als JSON-Liste (z. B. `[20]` für `count`),
   „Call“; „Cancel“ beendet einen laufenden Stream (der Knoten antwortet mit 499). Nicht neu
   laden: Die Wegwerf-Identität ändert sich dann, und das Token passt nicht mehr.

## Identität (WS20)

Standard ist eine **Wegwerf-Identität**: Der Seed entsteht mit `crypto.getRandomValues` und
liegt nur im Speicher; nach dem Neuladen ist es eine andere Peer-ID, das Token passt dann
nicht mehr. Mit „wiederkehrend“ liegt der Seed in IndexedDB, verschlüsselt mit einem nicht
exportierbaren AES-GCM-Schlüssel aus WebCrypto (`storedIdentity`, `forgetIdentity`). Die
Seite hält nie einen Root-Schlüssel; Tokens kommen von außen (von Hand, von einem Backend der
App oder später über eine Einladung). Empfohlen sind kurze Gültigkeit und nur die Rechte der
App.

## Mixed Content und `https://`

Eine Seite über `https://` darf kein `ws://` öffnen; der Browser blockiert das als Mixed
Content. Die Bibliothek überspringt deshalb von `https://`-Seiten alle `/ws`-Adressen außer zu
Loopback (`127.0.0.0/8`, `::1`, `localhost`) und wählt nur `/tls/ws` (WS19). Für eine Seite
über `https://` braucht der Knoten also `/tls/ws` mit einem Zertifikat, dem der Browser
vertraut, oder einen Reverse Proxy mit TLS davor (`ws.trustedProxies`, SPEC 3.1). Adressen
ohne WebSocket (TCP, lokaler Transport) überspringt der Browser immer.

## Ziele im LAN (Chrome „Local Network Access“)

Chrome fragt nach, bevor eine Seite aus dem Internet eine private Adresse (LAN, Loopback)
öffnet, und blockiert sie ohne Zustimmung. Knoten im LAN erreicht ein Browser daher am
einfachsten über eine Seite, die selbst im LAN liegt (`http://` mit der LAN-Adresse), oder über
den Reverse Proxy mit einem öffentlichen Namen (F7). Eine Seite über `http://localhost` darf
Knoten auf `127.0.0.1` ohne Nachfrage wählen.

## Eigene Seiten

```js
import { connectBrowser, invokeName, throwawayIdentity } from "./lib/alligator/browser.js";
const conn = await connectBrowser({ appKey: "my-net", ticket: "alg1…", tokens: ["alt1…"], identity: throwawayIdentity() });
console.log(await invokeName(conn, "echo", ["hello"]));
```

Über ein Relay geht es, wenn das Ticket eine Adresse wie
`/dns/relay.example/tcp/443/tls/ws/alg-relay/<relay>` enthält; das Token braucht dann auch
`node.relay.connect` (13.3).
