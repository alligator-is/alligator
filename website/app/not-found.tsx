import Link from "next/link"

export default function NotFound() {
	return (
		<>
			<h1>Not found</h1>
			<p>
				This page does not exist. Go to the <Link href="/">start page</Link>.
			</p>
		</>
	)
}
