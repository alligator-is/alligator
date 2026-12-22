import { PackageOpen } from "lucide-react"
import type { Metadata } from "next"
import { InstallList } from "@/components/install-list"
import { alternates, dict } from "@/lib/i18n"

type Props = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).downloads
	return { title: t.title, description: t.description, alternates: alternates(lang, "downloads/") }
}

export default async function Downloads({ params }: Props) {
	const { lang } = await params
	const t = dict(lang).downloads
	return (
		<>
			<h1>{t.title}</h1>
			<div className="note">
				<p className="note-title">
					<PackageOpen size="1em" aria-hidden />
					{t.comingTitle}
				</p>
				<p>{t.comingText}</p>
				<ul>
					<li>{t.app}</li>
					<li>{t.cmd}</li>
				</ul>
			</div>
			<h2>{t.libsTitle}</h2>
			<p>{t.libsText}</p>
			<InstallList lang={lang} />
		</>
	)
}
