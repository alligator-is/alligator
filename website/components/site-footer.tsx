import Link from "next/link"
import { legalPages } from "@/lib/legal"
import { REPO } from "@/lib/site"

/** Licenses, the contact (the project on GitHub) and the legal pages. */
export function SiteFooter() {
	return (
		<footer className="site-footer">
			<div className="inner">
				<p>
					<strong>Licenses</strong>
				</p>
				<ul>
					<li>
						Code: <a href="https://opensource.org/license/mit">MIT</a> or{" "}
						<a href="https://www.apache.org/licenses/LICENSE-2.0">Apache-2.0</a> at your option (MIT OR Apache-2.0).
					</li>
					<li>
						Specification, documentation and the texts of this site:{" "}
						<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>, Alligator contributors.
					</li>
					<li>The name “Alligator” is not licensed.</li>
				</ul>
				<p>
					<strong>Contact:</strong> <a href={REPO}>alligator-is/alligator on GitHub</a>, for questions and
					errors the <a href={`${REPO}/issues`}>issues</a>.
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
