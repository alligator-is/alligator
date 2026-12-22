import Link from "next/link"
import { Fill } from "@/components/fill"
import { dict } from "@/lib/i18n"

/** Impressum and privacy page before an address is set (`lib/legal.ts`). */
export default function LegalNotFound() {
	const t = dict("de").notFound
	return (
		<>
			<h1>{t.title}</h1>
			<p>
				<Fill text={t.text} values={{ home: <Link href="/de/">{t.home}</Link> }} />
			</p>
		</>
	)
}
