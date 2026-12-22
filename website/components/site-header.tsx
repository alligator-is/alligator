import Link from "next/link"
import { NavLinks } from "./nav-links"

/** The logo of the app on top, then the main navigation as black blocks. */
export function SiteHeader() {
	return (
		<header className="site-header">
			<Link href="/" className="logo" aria-label="Alligator – home">
				<img src="/brand/logo.png" width={256} height={256} alt="" />
			</Link>
			<NavLinks />
		</header>
	)
}
