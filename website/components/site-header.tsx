import Link from "next/link"
import { NavLinks } from "./nav-links"

/** The alligator photo on top, then the main navigation as black blocks. */
export function SiteHeader() {
	return (
		<header className="site-header">
			<Link href="/" className="logo" aria-label="Alligator – home">
				<img src="/logo.png" width={550} height={140} alt="" />
			</Link>
			<NavLinks />
		</header>
	)
}
