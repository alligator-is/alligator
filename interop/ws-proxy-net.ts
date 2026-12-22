/**
 * WebSocket behind a reverse proxy, inside the container (PLANUNG WS.7); started by
 * interop/docker-ws.ts. Two network namespaces on one bridge:
 *
 * - `px` (198.51.100.10 and .11): nginx on port 443 with TLS, certificate from an own test CA
 *   that this run puts into the certificate store of the container (`proxy.test`), and one from
 *   a CA nobody trusts (`wrong.test`). Behind it, on 127.0.0.1, nodes from node.json in TS, Go
 *   and Rust (`nattest`), each on `/ws` with its own path, `ws.trustedProxies` 127.0.0.1 and
 *   ping/dead 1 s; a Go node with the default 30 s on `/go-slow`. nginx closes a WebSocket
 *   after 3 s without data (`proxy_read_timeout`) and sends `Forwarded: for=<client>`.
 * - `cl` (198.51.100.20): the clients; outward only TCP port 443 is allowed (iptables).
 *
 * Checks per client language: over `/dns4/proxy.test/tcp/443/tls/ws/http-path/<lang>` to every
 * server language (echo, admin.status, 5 s quiet, echo again, gentle close; the server sees the
 * client address from `Forwarded` in admin.peers); the certificate of `wrong.test` is refused;
 * the direct TCP port of a node is blocked; without short pings the proxy ends the quiet
 * connection. Then a client without token at every server: the audit log notes the refusal with
 * the client address from `Forwarded`.
 *
 *   node ws-proxy-net.ts <work>      (as root, with NET_ADMIN)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const work = process.argv[2] ?? "/work";
const { decodeSequence } = await import(`${work}/js/src/cbor.ts`);
const { auditEntryFromValue } = await import(`${work}/js/src/audit.ts`);

const PROXY_IP = "198.51.100.10";
const WRONG_IP = "198.51.100.11";
const CLIENT_IP = "198.51.100.20";
const IDLE_MS = 1000;
const QUIET_MS = 5000;

function sh(cmd: string): string {
	const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr || r.stdout}`);
	return r.stdout;
}

let pairs = 0;
function veth(ns: string): void {
	const n = ++pairs;
	sh(`ip link add tmpa${n} type veth peer name tmpb${n}`);
	sh(`ip link set tmpa${n} name v-${ns} && ip link set v-${ns} master br0 up`);
	sh(`ip link set tmpb${n} netns ${ns} && ip -n ${ns} link set tmpb${n} name eth0`);
}

// --- network: proxy side and client side, outward only 443 ----------------------------------
spawnSync("sh", ["-c", "sysctl -qw net.bridge.bridge-nf-call-iptables=0 net.bridge.bridge-nf-call-ip6tables=0"]);
sh("ip link add br0 type bridge && ip link set br0 up");
for (const [ns, ips] of [
	["px", [PROXY_IP, WRONG_IP]],
	["cl", [CLIENT_IP]],
] as const) {
	sh(`ip netns add ${ns}`);
	veth(ns);
	for (const ip of ips) sh(`ip -n ${ns} addr add ${ip}/24 dev eth0`);
	sh(`ip -n ${ns} link set eth0 up && ip -n ${ns} link set lo up`);
}
const ipt = "ip netns exec cl iptables";
sh(`${ipt} -A OUTPUT -o eth0 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`);
sh(`${ipt} -A OUTPUT -o eth0 -p tcp --dport 443 -j ACCEPT`);
sh(`${ipt} -A OUTPUT -o eth0 -j REJECT`);
writeFileSync("/etc/hosts", `${readFileSync("/etc/hosts", "utf8")}\n${PROXY_IP} proxy.test\n${WRONG_IP} wrong.test\n`);

// --- test CAs: one in the store of the container, one nobody trusts ---------------------------
sh("mkdir -p /tmp/tls");
const ext = (name: string) => `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${name}\n`;
for (const [ca, name] of [
	["trusted", "proxy.test"],
	["untrusted", "wrong.test"],
] as const) {
	const d = "/tmp/tls";
	sh(`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ${d}/${ca}-ca-key.pem -out ${d}/${ca}-ca.pem -days 2 -subj "/CN=Alligator ${ca} test CA" -addext "keyUsage=critical,keyCertSign" 2>/dev/null`);
	sh(`openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ${d}/${name}-key.pem -out ${d}/${name}.csr -subj "/CN=${name}" 2>/dev/null`);
	writeFileSync(`${d}/${name}.ext`, ext(name));
	sh(`openssl x509 -req -in ${d}/${name}.csr -CA ${d}/${ca}-ca.pem -CAkey ${d}/${ca}-ca-key.pem -CAcreateserial -out ${d}/${name}.pem -days 2 -extfile ${d}/${name}.ext 2>/dev/null`);
}
sh("cp /tmp/tls/trusted-ca.pem /usr/local/share/ca-certificates/alligator-test.crt && update-ca-certificates 2>/dev/null");

// --- nginx --------------------------------------------------------------------------------
const PORTS = { ts: 4101, go: 4102, rust: 4103, "go-slow": 4104 } as const;
const upgrade = `proxy_http_version 1.1;
		proxy_set_header Upgrade $http_upgrade;
		proxy_set_header Connection "upgrade";
		proxy_set_header Host $host;
		proxy_set_header Forwarded "for=$remote_addr";
		proxy_read_timeout 3s;
		proxy_send_timeout 3s;`;
writeFileSync(
	"/tmp/nginx.conf",
	`worker_processes 1;
daemon off;
pid /tmp/nginx.pid;
error_log /tmp/nginx-error.log;
events {}
http {
	access_log off;
	server {
		listen ${PROXY_IP}:443 ssl;
		server_name proxy.test;
		ssl_certificate /tmp/tls/proxy.test.pem;
		ssl_certificate_key /tmp/tls/proxy.test-key.pem;
		${upgrade}
${Object.entries(PORTS)
	.map(([p, port]) => `		location = /${p} { proxy_pass http://127.0.0.1:${port}; }`)
	.join("\n")}
	}
	server {
		listen ${WRONG_IP}:443 ssl;
		server_name wrong.test;
		ssl_certificate /tmp/tls/wrong.test.pem;
		ssl_certificate_key /tmp/tls/wrong.test-key.pem;
		${upgrade}
		location / { proxy_pass http://127.0.0.1:${PORTS.go}; }
	}
}
`,
);
const procs: ChildProcess[] = [];
procs.push(spawn("ip", ["netns", "exec", "px", "nginx", "-c", "/tmp/nginx.conf"], { stdio: "inherit" }));

// --- nodes --------------------------------------------------------------------------------
const ENGINES = {
	go: [`${work}/nattest-go`],
	rust: [`${work}/nattest-rust`],
	ts: ["node", `${work}/js/src/bin/nattest.ts`],
} as const;
type Lang = keyof typeof ENGINES;
const langs: Lang[] = ["ts", "go", "rust"];
const P = (JSON.parse(sh(`${work}/nattest-rust init ${work}/nodes`)) as { peers: Record<string, string> }).peers;

function configure(dir: string, listen: string[], extra: Record<string, unknown> = {}): string {
	const file = `${work}/nodes/${dir}/node.json`;
	const j = JSON.parse(readFileSync(file, "utf8"));
	j.listen = listen;
	delete j.relay;
	Object.assign(j, extra);
	writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
	return file;
}

/** Serving node in `ns`; resolves after its first line. */
async function serve(ns: string, lang: Lang, config: string, env: Record<string, string>): Promise<void> {
	const [cmd, ...pre] = ENGINES[lang];
	const p = spawn("ip", ["netns", "exec", ns, cmd!, ...pre, "run", config], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
	procs.push(p);
	await new Promise<string>((res, rej) => {
		createInterface({ input: p.stdout! }).once("line", res);
		p.once("exit", (c) => rej(new Error(`${lang} node exited (${c})`)));
	});
}

type Dial = { connected?: boolean; echo?: boolean; admin?: boolean; quietEcho?: boolean; closeMs?: number; seenAs?: string };

function dial(lang: Lang, config: string, peer: string, ma: string, env: Record<string, string>): Promise<{ d?: Dial; out: string }> {
	const [cmd, ...pre] = ENGINES[lang];
	const p = spawn("ip", ["netns", "exec", "cl", cmd!, ...pre, "run", config, "dial", peer, ma], { env: { ...process.env, ...env } });
	let out = "";
	p.stdout.on("data", (b) => (out += b));
	p.stderr.on("data", (b) => (out += b));
	const timer = setTimeout(() => p.kill(), 90_000);
	return new Promise((res) => {
		p.once("exit", () => {
			clearTimeout(timer);
			const last = out.trim().split("\n").pop() ?? "";
			try {
				res({ d: JSON.parse(last) as Dial, out: out.trim() });
			} catch {
				res({ out: out.trim() });
			}
		});
	});
}

// servers: TS h1, Go h2, Rust b, Go r without short pings; all with a 1 s admission
const SERVERS: Array<{ path: keyof typeof PORTS; lang: Lang; dir: string; env: Record<string, string> }> = [
	{ path: "ts", lang: "ts", dir: "h1", env: { ALLIGATOR_WS_IDLE_MS: String(IDLE_MS) } },
	{ path: "go", lang: "go", dir: "h2", env: { ALLIGATOR_WS_IDLE_MS: String(IDLE_MS) } },
	{ path: "rust", lang: "rust", dir: "b", env: { ALLIGATOR_WS_IDLE_MS: String(IDLE_MS) } },
	{ path: "go-slow", lang: "go", dir: "r", env: {} },
];
for (const s of SERVERS) {
	const listen = [`/ip4/127.0.0.1/tcp/${PORTS[s.path]}/ws/http-path/${s.path}`];
	if (s.path === "go") listen.push("/ip4/0.0.0.0/tcp/4100"); // direct TCP, blocked for cl
	await serve("px", s.lang, configure(s.dir, listen, { ws: { trustedProxies: ["127.0.0.1"] }, limits: { admissionS: 1 } }), s.env);
}
const client = configure("a", ["/ip4/127.0.0.1/tcp/0"]);
// a client without token (from b-pm, without held/): the servers refuse it after 1 s
rmSync(`${work}/nodes/b-pm/held`, { recursive: true, force: true });
const stranger = configure("b-pm", ["/ip4/127.0.0.1/tcp/0"], { portMapping: false });

const via = (path: string, host = "proxy.test") => `/dns4/${host}/tcp/443/tls/ws/http-path/${path}`;
let failed = 0;
const row = (cols: string[], ok: boolean, detail: string) => {
	if (!ok) failed++;
	console.log(`${cols.map((c) => c.padEnd(9)).join("")}${ok ? "ok" : "ERROR ✗"}  ${detail}`);
};
const peerOf: Record<string, string> = { ts: P.h1!, go: P.h2!, rust: P.b!, "go-slow": P.r! };

console.log(`Over the proxy (https://proxy.test/<path>, ping ${IDLE_MS} ms, ${QUIET_MS} ms quiet, proxy timeout 3 s): server, client`);
for (const s of SERVERS.slice(0, 3)) {
	for (const c of langs) {
		const r = await dial(c, client, peerOf[s.path]!, via(s.path), { ALLIGATOR_WS_QUIET_MS: String(QUIET_MS), ALLIGATOR_DIAL_TRIES: "3" });
		const d = r.d;
		const ok = !!d && d.connected === true && d.echo === true && d.admin === true && d.quietEcho === true && (d.closeMs ?? 1e9) < 1500 && d.seenAs === CLIENT_IP;
		row([s.lang, c], ok, d ? `seenAs ${d.seenAs}, close ${d.closeMs} ms` : r.out);
	}
}

console.log("\nRefused: client, check");
for (const c of langs) {
	const wrong = await dial(c, client, P.h2!, via("go", "wrong.test"), { ALLIGATOR_DIAL_TRIES: "1" });
	row([c, "wrong"], wrong.d?.connected === false, "certificate of an untrusted CA");
	const direct = await dial(c, client, P.h2!, `/ip4/${PROXY_IP}/tcp/4100`, { ALLIGATOR_DIAL_TRIES: "1" });
	row([c, "port"], direct.d?.connected === false, "direct TCP port 4100 blocked, only 443 open");
	const slow = await dial(c, client, P.r!, via("go-slow"), { ALLIGATOR_WS_QUIET_MS: String(QUIET_MS), ALLIGATOR_DIAL_TRIES: "3" });
	row([c, "no-ping"], slow.d?.echo === true && slow.d?.quietEcho === false, "pings after 30 s: the proxy ends the quiet connection after 3 s");
}

console.log("\nAudit log (client without token, refused after 1 s): server");
for (const s of SERVERS.slice(0, 3)) {
	await dial("go", stranger, peerOf[s.path]!, via(s.path), { ALLIGATOR_DIAL_TRIES: "1" });
	await new Promise((r) => setTimeout(r, 300));
	const dir = `${work}/nodes/${s.dir}/audit`;
	const entries = readdirSync(dir)
		.filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f))
		.flatMap((f) => (decodeSequence(readFileSync(`${dir}/${f}`)) as unknown[]).map((v) => auditEntryFromValue(v)));
	const refused = entries.filter((e) => e?.kind === "rejected");
	row([s.lang], refused.some((e) => e.ip === CLIENT_IP), `rejected: ${refused.map((e) => `${e.detail}@${e.ip}`).join(", ") || "none"}`);
}

for (const p of procs) p.kill("SIGKILL");
console.log(failed === 0 ? "\nWebSocket behind the proxy: all checks passed" : `\nWebSocket behind the proxy: ${failed} errors`);
process.exit(failed === 0 ? 0 : 1);
