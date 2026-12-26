import { Info } from "lucide-react"
import type { Metadata } from "next"
import { Fill } from "@/components/fill"
import { InlineCode } from "@/components/inline-code"
import { InstallList } from "@/components/install-list"
import { alternates, dict } from "@/lib/i18n"
import { APP_FILES, APP_NUMBER, APP_RELEASE, CLI_FILES, CLI_RELEASE, fileUrl, READY_MADE } from "@/lib/install"

type Props = { params: Promise<{ lang: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { lang } = await params
	const t = dict(lang).downloads
	return { title: t.title, description: t.description, alternates: alternates(lang, "downloads/") }
}

const FILES = [...APP_FILES.map((f) => ({ ...f, release: APP_RELEASE })), ...(READY_MADE ? CLI_FILES.map((f) => ({ ...f, release: CLI_RELEASE })) : [])]

/** The files of the releases on GitHub, then the libraries and the command from the registries. */
export default async function Downloads({ params }: Props) {
	const { lang } = await params
	const t = dict(lang).downloads
	return (
		<div className="prose">
			<h1>{t.title}</h1>
			<h2>{t.programsTitle}</h2>
			<p>
				<Fill text={t.programsText} values={{ version: APP_NUMBER, cmd: <code>alligator</code> }} />
			</p>
			<table>
				<thead>
					<tr>
						<th scope="col">{t.system}</th>
						<th scope="col">{t.file}</th>
					</tr>
				</thead>
				<tbody>
					{FILES.map((f) => (
						<tr key={f.id}>
							<td>{t.files[f.id]}</td>
							<td>
								<a href={fileUrl(f.release, f.file)}>{f.file}</a>
							</td>
						</tr>
					))}
				</tbody>
			</table>
			<p>
				<Fill text={t.more} values={{ release: <a href={APP_RELEASE}>{t.release}</a> }} />
			</p>
			<div className="note">
				<p className="note-title">
					<Info size="1em" aria-hidden />
					{t.notesTitle}
				</p>
				<ul>
					{t.notes.map((n) => (
						<li key={n}>
							<InlineCode text={n} />
						</li>
					))}
				</ul>
			</div>
			<h2>{t.libsTitle}</h2>
			<p>{t.libsText}</p>
			<InstallList lang={lang} />
		</div>
	)
}
