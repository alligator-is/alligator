import { PackageOpen } from "lucide-react"
import type { Metadata } from "next"
import { InstallList } from "@/components/install-list"

export const metadata: Metadata = {
	title: "Downloads",
	description: "The Alligator desktop app, the command alligator and the libraries: coming with the first release.",
}

export default function Downloads() {
	return (
		<>
			<h1>Downloads</h1>
			<div className="note">
				<p className="note-title">
					<PackageOpen size="1em" aria-hidden />
					Coming with the first release
				</p>
				<p>Nothing is published yet. With the first release you will find here:</p>
				<ul>
					<li>the desktop app, with an installer and signed updates;</li>
					<li>the command alligator.</li>
				</ul>
			</div>
			<h2>Libraries and command</h2>
			<p>These are the package names for the first release:</p>
			<InstallList />
		</>
	)
}
