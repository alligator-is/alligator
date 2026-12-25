# Website alligator.is

The website of Alligator v2: a short overview, first steps for developers, the specification,
the API reference of the libraries, examples, the desktop app with its guides, and downloads. Next.js (App Router) with React, Fluent UI v9 and Lucide icons, built as a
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

## The guides as text pages

`node scripts/docs.ts` writes the page "Get started" and the guides as Markdown into `docs/en/` and
`docs/de/` of the repository, from the same texts, code and outputs as the site; it needs no npm
packages. Run it after each change to them and check the result in: CI runs it with `--check`.

## Sources

The site has no copy of its texts. `npm run build`, `dev` and `check` first run `npm run sync`
(`scripts/sync.ts`), which reads from the repository and writes `.generated/` and `public/brand/`
(not checked in):

| Read | Written | Used by |
|---|---|---|
| `spec/SPEC.md` | `.generated/spec/SPEC.md` | `/<lang>/spec/`, rendered with `marked` at build time |
| `spec/SPEC.<lang>.md` (translations: `en`, `fr`, `it`, `es`) | `.generated/spec/SPEC.<lang>.md`, `translations.json` | `/<lang>/spec/` in that language; languages without one get the English text |
| `ui/src/services/help.ts` (`GUIDES`, `TERMS`), `ui/src/texts/<lang>.ts` (`help.*`, `workspace.*`) | `.generated/help.json` | `/<lang>/app/…` |
| `js/src/` (from `main.ts`), `go/*.go`, `rust/src/` (the `pub mod`s of `lib.rs`) | `.generated/api.json` | `/<lang>/api/…`: every public declaration with its comment |
| `translations/api/<lang>/<code>.json` (checked in here) | — | the comments of the API reference in that language |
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
- The API reference shows the comments of the code, which are English, translated into the
  reader's language (see below); names, signatures and code stay as they are.

## API reference

`scripts/sync-api.ts` reads the declarations and their comments from the sources; nothing is
compiled and no Go or Rust toolchain is needed. TypeScript: the names `js/src/main.ts`
exports, followed through `export *` and `export { … } from`, one module per declaring file.
Go: the exported names of package `alligator` without tests, one module per file. Rust: the
`pub` items of each `pub mod`, the `pub fn`s of its `impl` blocks and what it re-exports from
private modules. A comment is the `/** */`, `//` or `///` block right above a declaration;
indented lines in it become code, and "SPEC 6.2" links to that section.

- **Planning left out:** the comments also point into the project's planning (`PLANUNG 3.4`,
  `(EL9)`, `step 4c.3`), which is not on the site. `scripts/api-clean.ts` drops those references
  from comments and from the comments inside declarations; the code keeps them.
- **Twins:** each entry links to the entry of the same name in the other two libraries
  (`heldFor` / `HeldFor` / `held_for`, `twins()` in `lib/api.ts`). Where a name occurs more than
  once there, the same kind and then the same module decide; if that leaves more than one, no link.
- **Translations:** `translations/api/<lang>/<code>.json` maps the key of an English comment
  (`docKey()` in `scripts/api-key.ts`: the first 16 hex characters of SHA-256 over its text) to
  its translation. A translation thus belongs to exactly one state of the comment: once the
  comment changes in the code, its key changes, and the site shows the English text there with
  the label "not translated yet" until it is translated again. Every API page says that the
  descriptions are translations and that the English text applies. Code in backticks, code
  blocks, `SPEC n` and link targets stay exactly as in English.

  ```
  node scripts/api-i18n.ts status              # how much is translated, per library and language
  node scripts/api-i18n.ts todo de go > x.json # the comments still to translate (key → English)
  node scripts/api-i18n.ts check               # code and references unchanged, keys still used
  node scripts/api-i18n.ts prune               # drop translations of comments that are gone
  node scripts/api-i18n.ts merge               # fold part files (go-01.json …) into go.json
  ```

  Use the terms of the specification in that language (`spec/SPEC.md` for German,
  `spec/SPEC.<lang>.md` for the others) and of the app (`ui/src/texts/<lang>.ts`).

## Get started

`/<lang>/start/` is for developers, in seven steps: install the command `alligator`, create a
project and a service (`alligator new`), start it with `alligator dev`, call it with
`alligator node call` or the app, add a method, test, and where to go next. The code of the
service is read from `cli/templates/`, so the page shows what the command writes; the added
method is in `content/start/add.*.txt`. Commands and outputs are in `lib/start.ts`, the app's
labels in the texts come from `ui/src/texts/<lang>.ts`. Before changing them, run the whole flow
against the code in a scratch folder, with `alligator` built from `cli/` (TypeScript with
`--lib <repository>` until the first release).

## Desktop app

`/<lang>/app/` shows the guides and terms of the app's help (from `ui/`), with a link to the
downloads.

## Layout

| Path | Content |
|---|---|
| `app/` | routes: `[lang]/` (start page, `spec/`, `api/[code]/[module]/`, `start/`, `app/`, `app/[guide]/`, `examples/`, `examples/[slug]/`, `downloads/`), `(start)/` (`/`, `/go/`), `(root)/` (`/preview/`), `(legal)/` (Impressum, privacy), `global-not-found.tsx` (404); each group has its own root layout |
| `components/` | frame (`site-frame.tsx`), header with language menu, footer, code block, search, contents, Fluent provider |
| `lib/` | texts per language (`i18n/`), loading the sources (`spec.ts`, `help.ts`, `api.ts`, `api-i18n.ts`), data of the pages (`examples.ts`, `install.ts`, `start.ts`, `site.ts`, `legal.ts` for the Impressum), the look (`look.ts`, `theme.ts`) |
| `content/` | the project files of the page "Get started" |
| `translations/` | the translated comments of the API reference |
| `styles/` | plain CSS: base, frame (header, language menu, footer), blocks, prose, specification |
| `scripts/` | `sync.ts` with `sync-*.ts` (sources) and `api-*.ts` (reading the API, leaving out the planning, keys and tool of the translations), `flatten-segments.ts` (fixes a Windows export), `published.ts` (what goes online), `serve.ts` (serve `out/` locally) |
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

Until name and address are set (`preview()` in `lib/legal.ts`), the site is only a preview and
stays offline. `npm run published` (`scripts/published.ts`) puts what goes online into
`published/`: `/`, `/go/` (for `go get`) and the 404 page, without scripts, with the few files
they need. It fails when one of them names another page of the site. With name and address set it
copies the whole export.

- `/`, `/go/` and the 404 page stand alone, without header and footer (`components/bare-frame.tsx`);
  `/` only says that the site is being built, with a link to the repository;
- the rest is built into `out/` as well, to look at it locally: `npm run build`, `npm run serve`,
  then `http://127.0.0.1:3211/preview/`, which picks the language like `/` does later;
- every page carries `<meta name="robots" content="noindex, nofollow">`, and a bar above the
  header says that the site is not published yet.

Once the address is set, the whole site goes online, `/` picks the language again, the bar and
the `noindex` are gone, and `/preview/` stays as a second way in that is never indexed.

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
`website/published/` (see Preview) with GitHub Pages (`configure-pages`, `upload-pages-artifact`,
`deploy-pages`) on pushes to `master` that change the site or its sources, or when started by
hand. It runs only when the repository variable `WEBSITE_PUBLISH` is `true`; without it both jobs
are skipped, so a push publishes nothing.

To publish: in the repository settings, Pages needs "GitHub Actions" as source and `alligator.is`
as custom domain (a domain can be the custom domain of only one repository at a time), then set
`WEBSITE_PUBLISH` to `true` and start the workflow. The DNS of `alligator.is` already points to
GitHub Pages. The site itself is public even if the repository is private.

## License

Code `MIT OR Apache-2.0`, texts CC BY 4.0, like the rest of the repository. The name “Alligator”
is not licensed.
