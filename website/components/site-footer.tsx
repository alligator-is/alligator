import Link from "next/link"
import { dict } from "@/lib/i18n"
import { legalPages } from "@/lib/legal"
import { REPO } from "@/lib/site"
import { Fill } from "./fill"

/** Licenses, the contact (the project on GitHub) and the legal pages. */
export function SiteFooter({ lang }: { lang: string }) {
	const t = dict(lang).footer
	return (
		<footer className="site-footer">
			<div className="inner">
				<p>
					<strong>{t.licenses}</strong>
				</p>
				<ul>
					<li>
						<Fill
							text={t.code}
							values={{
								mit: <a href="https://opensource.org/license/mit">MIT</a>,
								apache: <a href="https://www.apache.org/licenses/LICENSE-2.0">Apache-2.0</a>,
							}}
						/>
					</li>
					<li>
						<Fill text={t.texts} values={{ cc: <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a> }} />
					</li>
					<li>{t.name}</li>
				</ul>
				<p>
					<strong>{t.contactTitle}</strong>{" "}
					<Fill
						text={t.contact}
						values={{ repo: <a href={REPO}>{t.repo}</a>, issues: <a href={`${REPO}/issues`}>{t.issues}</a> }}
					/>
				</p>
				{legalPages() ? (
					<p className="legal" lang="de">
						<Link href="/impressum/">Impressum</Link> · <Link href="/datenschutz/">Datenschutz</Link>
					</p>
				) : null}
			</div>
		</footer>
	)
}
