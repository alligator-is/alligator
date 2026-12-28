# Alligator in the browser

A static page that connects to a node over WebSocket with a ticket and a token, shows `$describe` and
calls methods, streams too (SPEC 3.1). The library is `js/src/browser.ts`; it becomes `.js` without a
bundler, only by removing the types. The same steps with their output are in the guide
[`docs/en/browser.md`](../../docs/en/browser.md).

## Steps

1. Build the library (in the folder `js`):

   ```
   npm ci
   npm run build
   npm run build:browser -- --out ../examples/browser/lib
   ```

   `npm run build` compiles the npm package to `js/dist/`; the service in step 2 needs it.
   `build:browser` writes `lib/alligator/*.js`, the files it needs from the `@noble` packages to
   `lib/vendor/`, and `lib/importmap.json`. The import map is already inline in `index.html` (browsers do
   not load it from a file); `lib/` does not go into Git.

2. Create the node in a folder of its own outside the repository, never in the folder of the page
   (otherwise the web server also serves `node.seed` and the root). `/path/to/alligator` is the folder of
   the repository:

   ```
   alligator new service web-node --lang ts --lib /path/to/alligator --app-key my-net
   cp /path/to/alligator/examples/browser/methods.ts web-node/
   cd web-node
   alligator root init --file my-net.root
   ```

   `my-net` is the app key already filled in on the page. The command warns that it can be guessed; to try
   things on your own computer it is enough.

   In `node/node.json`, enter the root (the ID that `root init` has printed), add a WebSocket address and
   the origin of the page. Without the origin the node refuses every browser (empty = no browser,
   SPEC 11.4):

   ```json
   "roots": ["bq…"],
   "listen": ["/ip4/127.0.0.1/tcp/4100", "/ip4/127.0.0.1/tcp/4101/ws"],
   "ws": { "origins": ["http://localhost:8080"] }
   ```

   Start it with the example methods `echo` and `count` (a source with one item every 100 ms):

   ```
   alligator run
   ```

3. Serve the page, e.g. with `python -m http.server 8080 --bind 127.0.0.1` in this folder, and open
   exactly `http://localhost:8080/` (`http://127.0.0.1:8080/` is another origin and is refused). The page
   shows its peer ID.

4. Create a ticket and a token (in the folder `web-node`) and paste them into the page:

   ```
   alligator ticket create node/node.json --addr /ip4/127.0.0.1/tcp/4101/ws
   alligator token issue <peer ID of the page> --right echo --right count --expires 1d --file my-net.root
   ```

   Then press "Connect", choose a method, enter the arguments as a JSON list (e.g. `[20]` for `count`) and
   press "Call". "Cancel" ends a running stream (the node answers with 499). Do not reload the page: its
   throwaway identity would change, and the token would no longer fit.

## Identity

The default is a **throwaway identity**: the seed comes from `crypto.getRandomValues` and is only in
memory. After a reload it is another peer ID, and the token no longer fits. With "keep" the seed is in
IndexedDB, encrypted with an AES-GCM key from WebCrypto that cannot be exported (`storedIdentity`,
`forgetIdentity`). The page never holds a root key; tokens come from outside (by hand, from a backend of the
app or with an invitation). Give them a short life and only the rights the app needs.

## Mixed content and `https://`

A page on `https://` must not open `ws://`; the browser blocks it as mixed content. From such pages the
library therefore skips all `/ws` addresses except those to loopback (`127.0.0.0/8`, `::1`, `localhost`) and
dials only `/tls/ws`. So for a page on `https://` the node needs `/tls/ws` with a certificate the browser
trusts, or a reverse proxy with TLS in front of it (`ws.trustedProxies`, SPEC 3.1). Addresses without
WebSocket (TCP, local transport) are always skipped in the browser.

## Nodes in the local network (Chrome "Local Network Access")

Chrome asks before a page from the internet opens a private address (local network, loopback), and blocks it
without consent. The easiest way to a node in the local network is therefore a page that is served there as
well (`http://` with the local address), or the reverse proxy with a public name. A page on
`http://localhost` may dial nodes on `127.0.0.1` without a question.

## Your own pages

```js
import { connectBrowser, invokeName, throwawayIdentity } from "./lib/alligator/browser.js";
const conn = await connectBrowser({ appKey: "my-net", ticket: "alg1…", tokens: ["alt1…"], identity: throwawayIdentity() });
console.log(await invokeName(conn, "echo", ["hello"]));
```

It also works over a relay if the ticket holds an address like
`/dns/relay.example/tcp/443/tls/ws/alg-relay/<relay>`; then the token needs `node.relay.connect` as well
(SPEC 12.3).
