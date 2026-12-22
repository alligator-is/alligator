import { AppWindow, ArrowRight, BookOpen, Braces, Code, Download, Rocket } from "lucide-react"
import Link from "next/link"
import { Fill } from "@/components/fill"
import { InstallList } from "@/components/install-list"
import { dict, fill } from "@/lib/i18n"
import { loadSpec } from "@/lib/spec"

type Props = { params: Promise<{ lang: string }> }

const PAGES = [
	{ id: "start", Icon: Rocket },
	{ id: "spec", Icon: BookOpen },
	{ id: "api", Icon: Braces },
	{ id: "examples", Icon: Code },
	{ id: "app", Icon: AppWindow },
	{ id: "downloads", Icon: Download },
] as const

export default async function Home({ params }: Props) {
	const { lang } = await params
	const all = dict(lang)
	const t = all.home
	const { version } = loadSpec("de")
	return (
		<>
			<section className="hero">
				<div>
					<p className="kicker">{fill(t.kicker, { version })}</p>
					<h1>{t.h1}</h1>
					<p className="lead">
						<Fill text={t.lead} values={{ cmd: <code>alligator</code> }} />
					</p>
					<div className="actions">
						<Link className="button primary" href={`/${lang}/start/`}>
							{t.start}
							<ArrowRight size="1em" aria-hidden />
						</Link>
						<Link className="button" href={`/${lang}/spec/`}>
							{t.readSpec}
						</Link>
					</div>
				</div>
				<img className="hero-icon" src="/brand/logo.png" width={220} height={220} alt="" />
			</section>

			<ul className="tiles" aria-label={t.pagesLabel}>
				{PAGES.map(({ id, Icon }) => (
					<li key={id}>
						<Link href={`/${lang}/${id}/`}>
							<span className="tile-title">
								<Icon size="1em" aria-hidden />
								{all.nav[id]}
							</span>
							<span className="tile-text">{t.pages[id]}</span>
						</Link>
					</li>
				))}
			</ul>

			<h2>{t.whatTitle}</h2>
			<dl className="features">
				{t.features.map(([term, text]) => (
					<div key={term}>
						<dt>{term}</dt>
						<dd>{text}</dd>
					</div>
				))}
			</dl>
			<p>
				<Fill
					text={t.command}
					values={{ cmd: <code>alligator</code>, rust: <code>rust</code>, node: <code>node</code>, go: <code>go</code> }}
				/>
			</p>

			<h2>{t.getTitle}</h2>
			<p>{fill(t.getText, { version })}</p>
			<InstallList lang={lang} />
		</>
	)
}
