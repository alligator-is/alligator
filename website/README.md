# Website alligator.is

The website of Alligator v2: a short overview, the specification, the API reference of the
libraries, the help of the desktop app, examples and downloads. Next.js (App Router) with React, Fluent UI v9 and Lucide icons, built as a
static export for GitHub Pages under the custom domain `alligator.is`.

## Build

Node.js 22.18 or newer (the scripts in `scripts/` are TypeScript run by Node directly).

```
cd website
npm ci
npm run build      # sync the sources, then next build → out/
npm run serve      # serve out/ like GitHub Pages at http://127.0.0.1:3211/
npm run dev        # development server at http://127.0.0.1:3210/
npm run check      # type check
```

`out/` is the whole site: plain HTML, CSS, JS and pictures, no server needed.

## Sources

The site has no copy of its texts. `npm run build`, `dev` and `check` first run `npm run sync`
(`scripts/sync.ts`), which reads from the repository and writes `.generated/` and `public/brand/`
(not checked in):

| Read | Written | Used by |
|---|---|---|
| `spec/SPEC.md` | `.generated/spec/SPEC.md` | `/<lang>/spec/`, rendered with `marked` at build time |
| `spec/SPEC.<lang>.md` (translations: `en`, `fr`, `it`, `es`) | `.generated/spec/SPEC.<lang>.md`, `translations.json` | `/<lang>/spec/` in that language; languages without one get the English text |
| `ui/src/services/help.ts` (`GUIDES`, `TERMS`), `ui/src/texts/<lang>.ts` (`help.*`, `workspace.*`) | `.generated/help.json` | `/<lang>/help/…` |
| `js/src/` (from `main.ts`), `go/*.go`, `rust/src/` (the `pub mod`s of `lib.rs`) | `.generated/api.json` | `/<lang>/api/…`: every public declaration with its comment |
| `ui/src-tauri/icons/` (the app icon) | `public/brand/` | logo in the header, favicons |

The repository is found through `ALLIGATOR_REPO`, relative to `website/`; the default is `..`.
To build from another checkout, set it in the environment or in `website/.env.local`
(not checked in), e.g. `ALLIGATOR_REPO=../../other-checkout`. The script only reads there.

## Languages

The site is in the languages of the app: German, English, French, Italian and Spanish. Every page
is below `/<lang>/` (`/de/`, `/en/`, `/fr/`, `/it/`, `/es/`); the menu in the header leads to
the same page in another language. The address `/` sends the browser to the first of its
languages that the site has, otherwise to English; nothing is stored in the browser.

- The texts of the site are in `lib/i18n/<lang>.ts`, with the keys of `en.ts` (type `Dict`).
- The help comes from the app's texts; a text missing in a language falls back to English, as in
  the app. `lib/langs.ts` has the few help texts the app does not have.
- The specification is written in German (`spec/SPEC.md`, which applies). Each other language
  shows its translation `spec/SPEC.<lang>.md`; a language without one would get the English
  text with a note. The first line of a translation names the original it was made from
  (draft and git blob); once `SPEC.md` has changed, the page says so above the translation.
- Impressum and privacy page are German only (`/impressum/`, `/datenschutz/`).
- The API reference keeps the comments of the code, which are English; headings, search and
  navigation follow the reader's language.

## API reference

`scripts/sync-api.ts` reads the declarations and their comments from the sources; nothing is
compiled and no Go or Rust toolchain is needed. TypeScript: the names `js/src/main.ts`
exports, followed through `export *` and `export { … } from`, one module per declaring file.
Go: the exported names of package `alligator` without tests, one module per file. Rust: the
`pub` items of each `pub mod`, the `pub fn`s of its `impl` blocks and what it re-exports from
private modules. A comment is the `/** */`, `//` or `///` block right above a declaration;
indented lines in it become code, and "SPEC 6.2" links to that section.

## Layout

| Path | Content |
|---|---|
| `app/` | routes: `[lang]/` (start page, `spec/`, `api/[code]/[module]/`, `help/`, `help/[guide]/`, `examples/`, `examples/[slug]/`, `downloads/`), `(root)/` (`/`, `/go/`), `(legal)/` (Impressum, privacy), `global-not-found.tsx` (404); each group has its own root layout |
| `components/` | frame (`site-frame.tsx`), header with language menu, footer, code block, search, contents, Fluent provider |
| `lib/` | texts per language (`i18n/`), loading the sources (`spec.ts`, `help.ts`), data of the pages (`examples.ts`, `install.ts`, `site.ts`, `legal.ts` for the Impressum), the look (`look.ts`, `theme.ts`) |
| `styles/` | plain CSS: base, frame (header, language menu, footer), blocks, prose, specification |
| `scripts/` | `sync.ts` with `sync-*.ts` (sources) and `api-*.ts` (reading the API), `flatten-segments.ts` (fixes a Windows export), `serve.ts` (serve `out/` locally) |
| `public/` | `CNAME`; `brand/` (logo and favicons, copied by `npm run sync`) |

## Impressum

Name and address of the operator are never in the repository. The build reads them from the
variables `IMPRESSUM_NAME`, `IMPRESSUM_STREET`, `IMPRESSUM_PLACE`, `IMPRESSUM_COUNTRY` (default
`Deutschland`) and `IMPRESSUM_EMAIL` (optional): locally from `website/.env.local`, on GitHub
from repository variables of the same names (`.github/workflows/pages.yml`). Use an address for
the site (for example a c/o address of an address service), not a private home address.

Only when name and address are set are `/impressum/` and `/datenschutz/` built and linked in the
footer; without them both paths show the page "Not found", and the site is only a preview.

## Preview

Until name and address are set (`preview()` in `lib/legal.ts`), the site is built as a preview:

- `/` stands alone, without header and footer, and only says that the site is being built, with
  a link to the repository (`app/(start)/`);
- the site is reached through `/preview/`, which picks the language like `/` does later;
- every page carries `<meta name="robots" content="noindex, nofollow">`, and a bar above the
  header says that the site is not published yet.

Once the address is set, `/` picks the language again, the bar and the `noindex` are gone, and
`/preview/` stays as a second way in that is never indexed.

## Look

Dark, in the colours of the app icon (the logo): a dark green page (`#0d1812`), light text,
lime (`#a3e05a`) as the one accent for links, the main button and the keyboard focus. Text in
the system's sans-serif font, code in Source Code Pro (self-hosted with `@fontsource`, no Google
Fonts). A sticky bar with icon and navigation, cards and code blocks with rounded corners.

- `lib/look.ts` and the variables in `styles/base.css`: the colours (keep both in step);
- `lib/theme.ts`: the Fluent theme (dark, lime brand colour, system font);
- `components/fluent-hooks.ts`: restyles Fluent buttons, inputs and labels
  (`customStyleHooks_unstable`);
- `components/providers.tsx`: renders the Fluent styles at build time into the page
  (`RendererProvider`, `SSRProvider`, `renderToStyleElements` via `useServerInsertedHTML`), so a
  page never shows unstyled first.

## Screenshots

The help pages leave room for a screenshot of the app per guide (`components/screenshot.tsx`).
The acceptance of the app can make them (`ui/public/help/`, not checked in); they are not
published yet.

## Go vanity import

`/` and `/go/` carry
`<meta name="go-import" content="alligator.is git https://github.com/alligator-is/alligator">`,
so `go get alligator.is/go` finds the module in the folder `go/` of the repository once it is
public.

## Publishing

`.github/workflows/pages.yml` (in the root of the repository) builds `website/` and publishes
`website/out/` with GitHub Pages (`configure-pages`, `upload-pages-artifact`, `deploy-pages`) on
pushes to `master` that change the site or its sources, or when started by hand. It runs only
when the repository variable `WEBSITE_PUBLISH` is `true`; without it both jobs are skipped, so a
push publishes nothing.

To publish: in the repository settings, Pages needs "GitHub Actions" as source and `alligator.is`
as custom domain (a domain can be the custom domain of only one repository at a time), then set
`WEBSITE_PUBLISH` to `true` and start the workflow. The DNS of `alligator.is` already points to
GitHub Pages. The site itself is public even if the repository is private.

## License

Code `MIT OR Apache-2.0`, texts CC BY 4.0, like the rest of the repository. The name “Alligator”
is not licensed.
