import { InlineCode } from "@/components/inline-code"
import { Tabs } from "@/components/tabs"
import { barOf, type Chart, type Measurements as All, valueText } from "@/lib/measurements"

type Words = { title: string; text: string; unit: string }

/**
 * Measurements as bars, one card for each: a table whose cells draw their value, so that it reads
 * the same without colors and without seeing it. The panel is chosen once for all cards.
 */
export function Measurements({ all, words, lang, label }: { all: All; words: Words[]; lang: string; label: string }) {
	const card = (chart: Chart, { title, text, unit }: Words, id: string) => (
		<section key={title} className="chart">
			<h3>{title}</h3>
			<p>
				<InlineCode text={text} />
			</p>
			<table>
				{chart[id]!.map(([language, ...values], _, rows) => (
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
									<th scope="row">{all.columns[i]}</th>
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
	const panel = (id: string) => <div className="charts">{all.charts.map((c, i) => words[i] && card(c, words[i], id))}</div>
	return <Tabs label={label} panels={Object.entries(all.panels).map(([id, name]) => ({ id, name, panel: panel(id) }))} />
}
