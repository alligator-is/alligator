import { ImageIcon } from "lucide-react"
import { siteText } from "@/lib/langs"
import { findShot } from "@/lib/shots"

/**
 * A picture of the app (`lib/shots.ts`). Without one a guide keeps room for it (`placeholder`); a step
 * without one shows nothing.
 */
export function Screenshot({ lang, name, alt, placeholder = false }: { lang: string; name: string; alt: string; placeholder?: boolean }) {
	const shot = findShot(lang, name)
	if (shot) {
		return (
			<figure className="shot">
				<img src={shot.src} width={shot.width} height={shot.height} alt={alt} loading="lazy" decoding="async" />
			</figure>
		)
	}
	if (!placeholder) return null
	const text = siteText(lang, "screenshot")
	return (
		<figure className="shot">
			<div className="shot-frame" role="img" aria-label={`${text}: ${alt}`}>
				<ImageIcon size="2em" aria-hidden />
				<span>{text}</span>
			</div>
		</figure>
	)
}
