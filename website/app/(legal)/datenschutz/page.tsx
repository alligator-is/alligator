import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { GITHUB_PRIVACY, legalPages } from "@/lib/legal"
import { REPO } from "@/lib/site"

export function generateMetadata(): Metadata {
	if (!legalPages()) return { title: "Nicht gefunden", robots: { index: false } }
	return {
		title: "Datenschutz",
		description: "Datenschutzerklärung von alligator.is: keine Cookies, kein Tracking, Hosting bei GitHub Pages.",
	}
}

/** Privacy statement (German, as the operator lives in Germany). Only built with the Impressum. */
export default function Privacy() {
	if (!legalPages()) notFound()
	return (
		<article className="prose" lang="de">
			<h1>Datenschutz</h1>

			<h2>Verantwortlich</h2>
			<p>
				Verantwortlich für diese Website ist die Person, die im <Link href="/impressum/">Impressum</Link> genannt ist. Über die
				dort genannte Anschrift erreichen Sie sie auch in Fragen des Datenschutzes.
			</p>

			<h2>Hosting bei GitHub Pages</h2>
			<p>
				Die Seite liegt bei GitHub Pages, einem Dienst der GitHub, Inc., San Francisco, USA. Wenn Sie die Seite aufrufen,
				verarbeitet GitHub technisch nötige Daten, vor allem Ihre IP-Adresse, um die Seite auszuliefern und vor Missbrauch zu
				schützen. Rechtsgrundlage ist Art. 6 Abs. 1 lit. f DSGVO: das berechtigte Interesse, die Seite sicher und zuverlässig
				anzubieten. Der Betreiber selbst erhält diese Daten nicht.
			</p>
			<p>
				GitHub nimmt nach eigenen Angaben am EU-US Data Privacy Framework teil. Einzelheiten stehen in der{" "}
				<a href={GITHUB_PRIVACY}>Datenschutzerklärung von GitHub</a>.
			</p>

			<h2>Keine Cookies, kein Tracking</h2>
			<p>
				Die Seite setzt keine Cookies und verwendet keine Analyse- oder Tracking-Werkzeuge. Die Schrift wird vom selben Server
				geladen; Inhalte von Dritten werden nicht eingebunden.
			</p>

			<h2>Links zu GitHub</h2>
			<p>
				Die Seite verlinkt auf das <a href={REPO}>Projekt bei GitHub</a>. Wer dort ein Issue schreibt oder das Projekt
				aufruft, für den gilt die Datenschutzerklärung von GitHub.
			</p>

			<h2>Ihre Rechte</h2>
			<p>
				Sie haben das Recht auf Auskunft, Berichtigung, Löschung und Einschränkung der Verarbeitung Ihrer Daten sowie das Recht,
				der Verarbeitung zu widersprechen (Art. 15 bis 21 DSGVO). Außerdem können Sie sich bei einer
				Datenschutz-Aufsichtsbehörde beschweren (Art. 77 DSGVO). Wenden Sie sich dafür an die Anschrift im{" "}
				<Link href="/impressum/">Impressum</Link>.
			</p>
		</article>
	)
}
