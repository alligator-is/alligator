import { ArrowRight, BookOpen, Code, Download, LifeBuoy } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { InstallList } from "@/components/install-list"
import { loadSpec } from "@/lib/spec"
import { GO_IMPORT } from "@/lib/site"

/** The Go vanity import is also served here, so `go get alligator.is/go` can check the root. */
export const metadata: Metadata = { other: { "go-import": GO_IMPORT } }

const FEATURES: [string, string][] = [
	["Calls", "One primitive for call, notify, source, sink and duplex streams, with credits, cancel and timeouts. Arguments are checked against the schemas from $describe."],
	["Rights", "Biscuit tokens with Datalog decide who may call what: per method or prefix, through groups, for a limited time, revocable."],
	["Encryption", "Noise IK end to end. The default profile pq adds ML-KEM-768 against quantum computers, and ML-DSA-65 seals on tokens. Little traffic: a classic handshake takes 222 bytes."],
	["Finding each other", "Signed address records and tickets, mDNS in the LAN, relays, hole punching, port mapping, IPv6, and WebSocket also from browsers."],
	["Invitations", "A link or QR code with a one-time code; both sides compare a number. Your own devices are linked."],
	["Load balancing", "Calls go to the provider with the least load that fits what the call needs, optionally within groups and zones."],
	["Privacy", "A pseudonymous audit log with short retention, export and deletion per peer (GDPR, Swiss DSG)."],
]

const PAGES = [
	{ href: "/spec/", title: "Specification", text: "The protocol in full, with contents and search (German).", Icon: BookOpen },
	{ href: "/help/", title: "Help", text: "Step-by-step guides for the desktop app.", Icon: LifeBuoy },
	{ href: "/examples/", title: "Examples", text: "First node, methods in TS, Go and Rust, streams, invitations.", Icon: Code },
	{ href: "/downloads/", title: "Downloads", text: "App and command: coming with the first release.", Icon: Download },
]

export default function Home() {
	const { version } = loadSpec()
	return (
		<>
			<section className="hero">
				<div>
					<p className="kicker">Alligator v2 · draft {version}</p>
					<h1>Secure peer-to-peer RPC</h1>
					<p className="lead">
						Nodes offer methods, and Biscuit tokens decide who may call what. Connections are encrypted with Noise and, by
						default, also with the post-quantum ML-KEM. Native in TypeScript, Go and Rust, without FFI, with the command{" "}
						<code>alligator</code> and a desktop app.
					</p>
					<div className="actions">
						<Link className="button primary" href="/examples/first-node/">
							Get started
							<ArrowRight size="1em" aria-hidden />
						</Link>
						<Link className="button" href="/spec/">
							Read the specification
						</Link>
					</div>
				</div>
				<img className="hero-icon" src="/brand/logo.png" width={220} height={220} alt="" />
			</section>

			<ul className="tiles" aria-label="Pages">
				{PAGES.map(({ href, title, text, Icon }) => (
					<li key={href}>
						<Link href={href}>
							<span className="tile-title">
								<Icon size="1em" aria-hidden />
								{title}
							</span>
							<span className="tile-text">{text}</span>
						</Link>
					</li>
				))}
			</ul>

			<h2>What it does</h2>
			<dl className="features">
				{FEATURES.map(([term, text]) => (
					<div key={term}>
						<dt>{term}</dt>
						<dd>{text}</dd>
					</div>
				))}
			</dl>
			<p>
				The command <code>alligator</code> starts nodes with the engine <code>rust</code>, <code>node</code> or <code>go</code>,
				manages them and issues roots, tokens and tickets. The desktop app does the same with a user interface; its keys stay in
				its Rust part.
			</p>

			<h2>Get it</h2>
			<p>
				The protocol is a draft (specification {version}). Nothing is published as a package yet; these commands will work with
				the first release.
			</p>
			<InstallList />
		</>
	)
}
