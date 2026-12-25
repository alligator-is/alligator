/**
 * Software of others inside a package that its license files do not name (PLANUNG LZ4). Checked by
 * hand; look again when one of these packages gets a new version.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { npmPackage } from "./npm.ts"
import type { Pkg } from "./package.ts"

/** Entries for what lies inside the packages of the list; `ui` is the folder of the app. */
export function insidePackages(pkgs: Pkg[], ui: string): Pkg[] {
	const out: Pkg[] = []
	const loader = pkgs.find((p) => p.name === "webview2-com-sys")
	if (loader) {
		out.push({
			name: "WebView2 Loader (in webview2-com-sys)", version: loader.version, license: "BSD-3-Clause",
			url: "https://www.nuget.org/packages/Microsoft.Web.WebView2", holder: "Microsoft Corporation. All rights reserved.", texts: [], licensed: false,
		})
	}
	const monaco = pkgs.find((p) => p.name === "monaco-editor")
	if (monaco) {
		// an own copy, not the package of package-lock.json: its version is in the first line
		const copy = readFileSync(join(ui, "node_modules/monaco-editor/esm/vs/base/browser/dompurify/dompurify.js"), "utf8")
		const version = /@license DOMPurify (\S+)/.exec(copy)?.[1]
		if (!version) throw new Error("monaco-editor: no DOMPurify with a version any more, see scripts/licenses/inside.ts")
		out.push({ ...npmPackage(join(ui, "node_modules/dompurify")), name: "dompurify (in monaco-editor)", version, source: undefined })
		out.push({
			name: "Codicons, the icon font (in monaco-editor)", version: monaco.version, license: "CC-BY-4.0",
			url: "https://github.com/microsoft/vscode-codicons", holder: "Microsoft Corporation", licensed: true,
			texts: ["Codicons\n\nCopyright (c) Microsoft Corporation\n\nThe icons are licensed under the Creative Commons Attribution 4.0 International\nPublic License: https://creativecommons.org/licenses/by/4.0/legalcode\nThe font is used unchanged."],
		})
	}
	return out
}
