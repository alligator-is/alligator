import Link from "next/link"
import { NavLinks } from "./nav-links"

/** The sticky bar: app icon and name on the left, the main navigation on the right. */
export function SiteHeader() {
	return (
		<header className="site-header">
			<div className="bar">
				<Link href="/" className="logo">
					<img src="/brand/icon-64.png" width={32} height={32} alt="" />
					<span>Alligator</span>
				</Link>
				<NavLinks />
			</div>
		</header>
	)
}
