import type { Metadata } from "next"
import Link from "next/link"
import { OPERATOR, operatorMissing } from "@/lib/legal"
import { REPO } from "@/lib/site"

export const metadata: Metadata = {
	title: "Impressum",
	description: "Impressum von alligator.is, einem nicht kommerziellen Open-Source-Projekt.",
}

if (operatorMissing()) {
	const text = "impressum: IMPRESSUM_NAME, IMPRESSUM_STREET and IMPRESSUM_PLACE are not set (see lib/legal.ts)"
	if (process.env.CI) throw new Error(text)
	console.warn(text)
}

/** Legal notice (German): name and address of the operator, contact. */
export default function Impressum() {
	const missing = operatorMissing()
	return (
		<article className="prose" lang="de">
			<h1>Impressum</h1>
			<p>Angaben nach § 18 Abs. 1 Medienstaatsvertrag (MStV)</p>
			{missing ? (
				<div className="note">
					<p>Name und Anschrift folgen.</p>
				</div>
			) : (
				<address className="operator">
					{OPERATOR.name}
					<br />
					{OPERATOR.street}
					<br />
					{OPERATOR.place}
					<br />
					{OPERATOR.country}
				</address>
			)}

			<h2>Kontakt</h2>
			<p>
				{OPERATOR.email ? (
					<>
						E-Mail: <a href={`mailto:${OPERATOR.email}`}>{OPERATOR.email}</a>
						<br />
					</>
				) : null}
				Fragen und Fehler: <a href={`${REPO}/issues`}>Issues des Projekts bei GitHub</a>
			</p>

			<h2>Über das Projekt</h2>
			<p>
				Alligator ist ein nicht kommerzielles Open-Source-Projekt. Es wird nichts verkauft und keine Werbung gezeigt. Zum
				Datenschutz siehe die <Link href="/datenschutz/">Datenschutzerklärung</Link>.
			</p>
		</article>
	)
}
