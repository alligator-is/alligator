/**
 * Software of others inside a package that its license files do not name (PLANUNG LZ4), and what the
 * Tauri bundler adds on its own (LZ7, LZ8). Checked by hand; look again when one of these packages or
 * `@tauri-apps/cli` gets a new version.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { npmPackage } from "./npm.ts"
import type { Pkg } from "./package.ts"

/** An entry with the usual text of its license, as we have no license file of it here. */
const byHand = (name: string, version: string, license: string, url: string, holder = `the authors of ${url}`): Pkg =>
	({ name, version, license, url, holder, texts: [], licensed: false })

const GST = "https://gitlab.freedesktop.org/gstreamer/gstreamer-rs"
const GTK = "https://github.com/gtk-rs/gtk-rs-core"

/**
 * `libgsttauriasset.so`: Tauri puts it into every deb and rpm, for audio and video over `asset://`. We
 * do not use it, but it cannot be left out. The Rust packages in it, from its `Cargo.lock`; those that
 * the app has as well (`libc`, `memchr`, `bitflags`, `futures-*` …) are in the list already.
 */
const TAURI_GSTREAMER: Pkg[] = [
	byHand("gst-plugin-tauri (libgsttauriasset.so, added by Tauri)", "0.0.2", "MIT OR Apache-2.0", "https://github.com/tauri-apps/tauri-gstreamer-plugin", "2017 - Present Tauri Apps Contributors"),
	...["gstreamer", "gstreamer-base"].map((n) => byHand(`${n} (in gst-plugin-tauri)`, "0.25.4", "MIT OR Apache-2.0", GST)),
	...["gstreamer-sys", "gstreamer-base-sys"].map((n) => byHand(`${n} (in gst-plugin-tauri)`, "0.25.4", "MIT", GST)),
	byHand("glib (in gst-plugin-tauri)", "0.22.10", "MIT", GTK),
	...["glib-sys", "gobject-sys", "gio-sys"].map((n) => byHand(`${n} (in gst-plugin-tauri)`, "0.22.9", "MIT", GTK)),
	byHand("itertools (in gst-plugin-tauri)", "0.15.0", "MIT OR Apache-2.0", "https://github.com/rust-itertools/itertools"),
	byHand("kstring (in gst-plugin-tauri)", "2.0.5", "MIT OR Apache-2.0", "https://github.com/cobalt-org/kstring"),
	byHand("muldiv (in gst-plugin-tauri)", "1.0.1", "MIT", "https://github.com/sdroege/rust-muldiv"),
	byHand("num-integer (in gst-plugin-tauri)", "0.1.47", "MIT OR Apache-2.0", "https://github.com/rust-num/num-integer"),
	byHand("num-rational (in gst-plugin-tauri)", "0.4.2", "MIT OR Apache-2.0", "https://github.com/rust-num/num-rational"),
	byHand("option-operations (in gst-plugin-tauri)", "0.6.1", "MIT/Apache-2.0", "https://github.com/fengalin/option-operations"),
]

/**
 * The Windows installer itself. Only with `"compression": "zlib"` in `tauri.conf.json`: the part of
 * NSIS that unpacks `lzma` is under the CPL-1.0, which is not on our list.
 */
const NSIS: Pkg[] = [
	byHand("NSIS (the installer)", "3.13", "Zlib", "https://nsis.sourceforge.io", "1999-2026 Contributors"),
	byHand("nsis_tauri_utils (in the installer)", "0.6.1", "MIT OR Apache-2.0", "https://github.com/tauri-apps/nsis-tauri-utils", "Tauri Programme within the Commons Conservancy"),
]

/**
 * The C library and the memory allocator in a static program for Linux (`…-linux-musl`, PLANUNG FP).
 * Rust brings its own copy of musl: `strings <sysroot>/lib/rustlib/<target>/lib/self-contained/libc.a`
 * shows the version. LLVM's libunwind next to it asks for no notice in a compiled program (LLVM
 * exception). mimalloc is the package mimalloc2-dev of the Alpine that builds the release.
 */
export function staticParts(target: string): Pkg[] {
	if (!target.endsWith("-linux-musl")) return []
	return [
		byHand("musl (C library, in the static program)", "1.2.5", "MIT", "https://musl.libc.org", "2005-2020 Rich Felker, et al."),
		byHand("mimalloc (memory allocator, in the static program)", "2.5.2", "MIT", "https://github.com/microsoft/mimalloc", "2018-2026 Microsoft Corporation, Daan Leijen"),
	]
}

/** Entries for what lies inside the packages of the list; `ui` is the folder of the app. */
export function insidePackages(pkgs: Pkg[], ui: string): Pkg[] {
	const out: Pkg[] = []
	const loader = pkgs.find((p) => p.name === "webview2-com-sys")
	if (loader) {
		out.push({
			name: "WebView2 Loader (in webview2-com-sys)", version: loader.version, license: "BSD-3-Clause",
			url: "https://www.nuget.org/packages/Microsoft.Web.WebView2", holder: "Microsoft Corporation. All rights reserved.", texts: [], licensed: false,
		}, ...NSIS)
	}
	// only the app under Linux has it
	if (pkgs.some((p) => p.name === "webkit2gtk")) out.push(...TAURI_GSTREAMER)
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
