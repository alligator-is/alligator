// Example page (PLANUNG WS.8): connects with ticket and tokens to a node, shows $describe
// and calls a method; streams show their items. The library comes from ./lib
// (npm run build:browser -- --out ../examples/browser/lib).
import {
	closeRpc,
	connectBrowser,
	describe,
	forgetIdentity,
	identityPeerId,
	invokeName,
	openStreamName,
	parseTicket,
	peerIdProfile,
	peerIdText,
	remoteManifest,
	storedIdentity,
	streamCloseSend,
	streamRecv,
	streamResult,
	streamSend,
	throwawayIdentity,
} from "./lib/alligator/browser.js";

const KIND = ["Aufruf", "Sink", "Source", "Duplex", "Notify"];
const $ = (id) => document.getElementById(id);
const out = $("out");
let identity = throwawayIdentity();
let conn;
let methods = [];
let running;

/** Values as JSON: bytes as hex:…, big integers as text. */
const show = (v) =>
	JSON.stringify(v, (_, x) => (x instanceof Uint8Array ? "hex:" + [...x].map((b) => b.toString(16).padStart(2, "0")).join("") : typeof x === "bigint" ? x.toString() : x), 2);
const log = (text, cls) => {
	const line = document.createElement("div");
	line.textContent = text;
	if (cls) line.className = cls;
	out.append(line);
	out.scrollTop = out.scrollHeight;
};

/** Profile of the node from the ticket (pq or classic), so the peer ID matches the token. */
function profile() {
	try {
		return peerIdProfile(parseTicket($("ticket").value.trim()).peerId);
	} catch {
		return "pq";
	}
}

async function showPeer() {
	$("peer").textContent = `${identityPeerId(identity, profile())} (${profile()})`;
}

$("keep").addEventListener("change", async () => {
	identity = $("keep").checked ? await storedIdentity() : throwawayIdentity();
	await showPeer();
});
$("forget").addEventListener("click", async () => {
	await forgetIdentity();
	identity = $("keep").checked ? await storedIdentity() : throwawayIdentity();
	await showPeer();
	log("Identität vergessen, neue Peer-ID");
});
$("ticket").addEventListener("input", showPeer);

$("connect").addEventListener("click", async () => {
	try {
		$("connect").disabled = true;
		const tokens = $("tokens").value.split(/\s+/).filter(Boolean);
		conn = await connectBrowser({ appKey: $("appKey").value.trim(), ticket: $("ticket").value.trim(), tokens, identity });
		log(`verbunden mit ${peerIdText(conn.sc.remotePeerId)}`);
		log(show(await describe(conn)));
		methods = await remoteManifest(conn);
		$("method").replaceChildren(...methods.map((m) => new Option(`${m.name} (${KIND[m.kind] ?? m.kind})`, m.name)));
		for (const id of ["method", "call", "close"]) $(id).disabled = false;
	} catch (e) {
		log(`Fehler: ${e.message}`, "error");
		$("connect").disabled = false;
	}
});

$("close").addEventListener("click", () => {
	closeRpc(conn);
	conn = undefined;
	for (const id of ["method", "call", "close", "cancel"]) $(id).disabled = true;
	$("connect").disabled = false;
	log("getrennt");
});

$("call").addEventListener("click", async () => {
	const m = methods.find((x) => x.name === $("method").value);
	if (!m) return;
	const lines = $("args").value.split("\n");
	running = new AbortController();
	$("cancel").disabled = false;
	try {
		const args = JSON.parse(lines[0] || "[]");
		if (m.kind === 0 || m.kind === 4) {
			log(`${m.name} → ${show(await invokeName(conn, m.name, args, running.signal))}`);
		} else {
			const s = await openStreamName(conn, m.name, args, running.signal);
			// Sink and duplex: one item per further line, then the end; the library waits for credits
			if (m.kind === 1 || m.kind === 3) {
				for (const l of lines.slice(1).filter((x) => x.trim())) await streamSend(s, JSON.parse(l), running.signal);
				streamCloseSend(s);
			}
			if (m.kind === 2 || m.kind === 3) {
				for (;;) {
					const r = await streamRecv(s, running.signal);
					if (r.done) break;
					log(`  item ${show(r.value)}`);
				}
			}
			log(`${m.name} → ${show(await streamResult(s, running.signal))}`);
		}
	} catch (e) {
		log(`${m.name}: ${e.name === "AbortError" ? "abgebrochen" : e.message}`, "error");
	} finally {
		$("cancel").disabled = true;
	}
});

$("cancel").addEventListener("click", () => running?.abort());

showPeer();
