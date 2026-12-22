/**
 * The emergency sheet of a network: a page to print and keep apart from the backup, with what is
 * needed to restore and sign again (passphrase, root ID, app key, where the files were). The HTML
 * is escaped; `printSheet` prints it in the app's window without storing it anywhere.
 */

export type EmergencySheet = {
	title: string
	date: string
	/** Label and value pairs, in order; values are shown in a monospace font. */
	rows: [string, string][]
	/** Notes below the table. */
	notes: string[]
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]!)

/** Style of the sheet, scoped to `#print-sheet`. */
export const SHEET_CSS = `@page{size:A4;margin:20mm}
#print-sheet{font-family:system-ui,sans-serif;color:#000;background:#fff}
#print-sheet h1{font-size:20pt;margin:0 0 4pt}#print-sheet .date{color:#444;margin-bottom:14pt}
#print-sheet table{border-collapse:collapse;width:100%}
#print-sheet th{text-align:left;vertical-align:top;padding:6pt 10pt 6pt 0;width:32%;font-weight:600}
#print-sheet td{font-family:Consolas,monospace;font-size:12pt;word-break:break-all;padding:6pt 0;border-bottom:1px solid #999}
#print-sheet ul{margin-top:16pt;line-height:1.5}`

/** The inner HTML of the sheet. */
export function emergencySheetHtml(sheet: EmergencySheet): string {
	const rows = sheet.rows.map(([k, v]) => `<tr><th>${escape(k)}</th><td>${escape(v)}</td></tr>`).join("")
	const notes = sheet.notes.map((n) => `<li>${escape(n)}</li>`).join("")
	return `<h1>${escape(sheet.title)}</h1><div class="date">${escape(sheet.date)}</div><table>${rows}</table><ul>${notes}</ul>`
}

/** Prints the sheet: only it is shown while printing; it is removed again afterwards. */
export function printSheet(sheet: EmergencySheet): void {
	const box = document.createElement("div")
	box.id = "print-sheet"
	box.innerHTML = emergencySheetHtml(sheet)
	const style = document.createElement("style")
	style.textContent = `#print-sheet{display:none}@media print{body>*:not(#print-sheet){display:none!important}#print-sheet{display:block}}${SHEET_CSS}`
	document.body.append(box, style)
	const done = () => {
		box.remove()
		style.remove()
		window.removeEventListener("afterprint", done)
	}
	window.addEventListener("afterprint", done)
	window.print()
	// some engines give no afterprint: the sheet must not stay in the page
	setTimeout(done, 60_000)
}
