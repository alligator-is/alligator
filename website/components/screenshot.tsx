import { ImageIcon } from "lucide-react"
import { siteText } from "@/lib/langs"

/** Room for a screenshot of the app; the pictures are not published yet. */
export function Screenshot({ lang, title }: { lang: string; title: string }) {
	const text = siteText(lang, "screenshot")
	return (
		<figure className="shot">
			<div className="shot-frame" role="img" aria-label={`${text}: ${title}`}>
				<ImageIcon size="2em" aria-hidden />
				<span>{text}</span>
			</div>
		</figure>
	)
}
