# Website alligator.is

The website of Alligator v2: a short overview, the specification, the help of the desktop app,
examples and downloads. Next.js (App Router) with React, Fluent UI v9 and Lucide icons, built as a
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
| `spec/SPEC.md` | `.generated/spec/SPEC.md` | `/spec/`, rendered with `marked` at build time |
| `ui/src/services/help.ts` (`GUIDES`, `TERMS`), `ui/src/texts/<lang>.ts` (`help.*`, `workspace.*`) | `.generated/help.json` | `/help/`, `/<lang>/help/…` |
| `ui/src-tauri/icons/` (the app icon) | `public/brand/` | logo in the header, favicons |

The repository is found through `ALLIGATOR_REPO`, relative to `website/`; the default is `..`.
To build from another checkout, set it in the environment or in `website/.env.local`
(not checked in), e.g. `ALLIGATOR_REPO=../../other-checkout`. The script only reads there.

The help has one route per language whose texts file exists (`de`, `en`, later `fr`, `it`, `es`);
a text missing in a language falls back to English, as in the app.

## Layout

| Path | Content |
|---|---|
| `app/` | routes: `/`, `/spec/`, `/help/`, `/[lang]/help/`, `/[lang]/help/[guide]/`, `/examples/`, `/examples/[slug]/`, `/downloads/`, `/go/` |
| `components/` | header, footer, code block, search, contents, Fluent provider |
| `lib/` | loading the sources (`spec.ts`, `help.ts`), data of the pages (`examples.ts`, `install.ts`, `site.ts`, `legal.ts` for the Impressum), the look (`look.ts`, `theme.ts`) |
| `styles/` | plain CSS: base, frame (card, header, footer), blocks, prose, specification |
| `scripts/` | `sync.ts` with `sync-*.ts` (sources), `flatten-segments.ts` (fixes a Windows export), `serve.ts` (serve `out/` locally) |
| `public/` | `CNAME`; `brand/` (logo and favicons, copied by `npm run sync`) |

## Impressum

Name and address of the operator are never in the repository. The build reads them from the
variables `IMPRESSUM_NAME`, `IMPRESSUM_STREET`, `IMPRESSUM_PLACE`, `IMPRESSUM_COUNTRY` (default
`Deutschland`) and `IMPRESSUM_EMAIL` (optional): locally from `website/.env.local`, on GitHub
from repository variables of the same names (`.github/workflows/pages.yml`). Use an address for
the site (for example a c/o address of an address service), not a private home address.

Only when name and address are set are `/impressum/` and `/datenschutz/` built and linked in the
footer; without them both paths show the page "Not found".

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
`website/out/` with GitHub Pages (`configure-pages`, `upload-pages-artifact`, `deploy-pages`).
It runs on pushes to `master` that change the site or its sources. In the repository settings,
Pages needs "GitHub Actions" as source and `alligator.is` as custom domain; the site itself is
public even if the repository is private.

## License

Code `MIT OR Apache-2.0`, texts CC BY 4.0, like the rest of the repository. The name “Alligator”
is not licensed.
