import { InlineCode } from "@/components/inline-code"
import { Tabs } from "@/components/tabs"
import { barOf, type Chart, PROTOCOLS, SYSTEMS, type System, valueText } from "@/lib/measurements"

type Words = { title: string; text: string; unit: string }

/**
 * Measurements as bars, one card for each: a table whose cells draw their value, so that it reads
 * the same without colors and without seeing it. The system is chosen once for all cards.
 */
export function Measurements({ charts, words, lang, label }: { charts: Chart[]; words: Words[]; lang: string; label: string }) {
	const card = (chart: Chart, { title, text, unit }: Words, system: System) => (
		<section key={title} className="chart">
			<h3>{title}</h3>
			<p>
				<InlineCode text={text} />
			</p>
			<table>
				{chart[system].map(([language, ...values], _, rows) => (
					<tbody key={language}>
						{values.map((value, i) => {
							const { solid, whole } = barOf(value, rows)
							return (
								<tr key={i}>
									{i === 0 && (
										<th scope="rowgroup" rowSpan={values.length}>
											{language}
										</th>
									)}
									<th scope="row">{PROTOCOLS[i]}</th>
									<td>
										<span className="value-line">
											<span className={`value-bar value-${i + 1}`} style={{ width: `calc((100% - 8rem) * ${whole / 100})` }} aria-hidden>
												<span style={{ width: `${(100 * solid) / whole}%` }} />
											</span>
											{valueText(value, unit, lang)}
										</span>
									</td>
								</tr>
							)
						})}
					</tbody>
				))}
			</table>
		</section>
	)
	const panel = (system: System) => <div className="charts">{charts.map((c, i) => words[i] && card(c, words[i], system))}</div>
	return <Tabs label={label} panels={(Object.keys(SYSTEMS) as System[]).map((id) => ({ id, name: SYSTEMS[id], panel: panel(id) }))} />
}
