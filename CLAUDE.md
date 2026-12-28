# alanjones.dev

Personal website of Alan Jones, deployed to Cloudflare at https://alanjones.dev.
**`docs/SPEC.md` is the source of truth for design and content decisions.** Read it before
changing anything visual. `docs/TERRAIN_CONTRACT.md` defines the terrain data contract.

## Stack

- **Astro 7** (static output), **TypeScript**, hand-written **CSS** with custom properties.
- **Content collections** in Markdown (`src/content.config.ts`), rendered by the shared
  `@survey-studio/render` package (`studio/packages/render`) through Astro's `markdown.processor`
  (`studioMarkdown` in `astro.config.mjs`), the same renderer the studio preview uses. Reference
  cards, terrain plates and responsive `/media/` images resolve from `src/lib/render-resolvers.mjs`.
- Self-hosted fonts via Fontsource: Newsreader (serif), Bricolage Grotesque (sans),
  IBM Plex Mono (annotation).
- `@astrojs/rss` (notes feed at `/rss.xml`), `@astrojs/sitemap`.
- No UI framework, no CSS framework, no analytics. Client-side JS exists only on the homepage:
  a tiny inline redirect for old `/#/notes/<slug>` links, and the Living Terrain (below), which
  is progressive enhancement over a static SVG. Every other page ships no JavaScript.

## Commands

- `npm run dev` — dev server (http://localhost:4321); drafts visible and marked.
- `npm run content:pull` — fetch the live published content from Survey Studio (needs
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`). `npm run content:fixtures` — reset to the
  snapshot in `fixtures/content/`. `dev`, `build` and `check` copy the fixtures in first when
  there is no content yet (`scripts/content.mjs ensure`).
- `npm run build` — production build into `dist/`; drafts excluded.
- `npm run check` — `astro check` type-checking. Run `check` and `build` after changes;
  both must pass with zero errors.
- `npm run preview` — serve `dist/`.
- `SHOW_DRAFTS=true npm run build` — review build including drafts (separate cache). Never deploy.
- `node scripts/shots.cjs` — re-capture the project screenshots in `public/shots/` from the live
  projects (needs Playwright + Chromium and network access; not a dependency). Update the sizes
  and alt text in `src/data/shots.ts` if a screen has changed.
- `node scripts/render-og.cjs` — re-render `public/og.png` and `public/apple-touch-icon.png`
  from `scripts/og-image.html` (needs Playwright + Chromium available; not a dependency). The OG
  card uses `public/terrain/mount-desert-island-01/static.svg`; re-render it if that study changes.

## Layout of the repo

```
src/
  content.config.ts        collection schemas (notes, projects, workbench, pages)
  content/                 NOT IN GIT: written before each build by scripts/content.mjs
    notes/*.md             articles
    projects/*.md          projects
    workbench/*.md         experiments (an empty collection shows an empty state)
    pages/*.md             home, now, about, colophon, notes, projects, workbench copy
  data/site.ts             site name, nav, contact links
  data/shots.ts            project screenshots: sizes, alt text, which a project leads with
  data/project-figures.ts  figures set into a project's write-up, and the words each follows
  lib/content.ts           collection helpers, draft filtering, date formatting, getNav()
  lib/blocks.ts            splits rendered text into blocks; places figures in a write-up
  lib/drafts.mjs           SHOW_DRAFTS (the "[Draft…]" placeholders are handled by the renderer)
  lib/render-resolvers.mjs project/article/terrain/media lookups for the renderer
  data/redirects.json      NOT IN GIT: old URL → new URL from the studio; read by astro.config
  styles/editorial.css     note/prose page styles shared with the studio preview
  styles/global.css        tokens, grid, shared type, prose
  layouts/                 BaseLayout (head/meta/header/footer), ProsePage
  components/              header, footer, monogram, section heads, photo frame
  components/Shot.astro    one project screenshot (srcset from data/shots.ts)
  components/ProjectFigure.astro  a figure in a write-up: screenshot, pair, or diagram
  components/exhibits/     one arrangement of pictures per project, for the Projects page
  components/diagrams/     diagrams used as project figures
  components/StudyMaps.astro  still terrain studies in a row, linking to /?study=<id>
  components/StudyPicker.astro  the six studies as small pictures under the hero; picks one in place
  components/terrain/      Living Terrain: real USGS contour studies, explore and relief modes
  pages/                   routes
public/                    favicon.svg, og.png, apple-touch-icon.png
public/shots/              project screenshots, written by scripts/shots.cjs, listed in src/data/shots.ts
public/terrain/, src/data/terrain/, terrain/   terrain pipeline output (do not hand-edit)
public/media/<id>/         NOT IN GIT: image derivatives + media.json pulled from the studio's R2
fixtures/content/          snapshot of the content (17 Dec 2026) for PR checks and offline work;
                           test data, never deployed, not kept in sync with the live site
scripts/content.mjs        pull | fixtures | ensure | verify (see studio/docs/PUBLISHING.md)
api/, vercel.json          separate Vercel function from the old site (not part of the build)
```

## Adding content

**Content lives in Survey Studio (`studio/`), not in this repository.** Writing, editing,
publishing, renaming and deleting happen in the studio; publishing records the version in the
studio's D1 database and starts `site-deploy.yml`, which pulls all published content
(`scripts/content.mjs pull`) and deploys. Do not add content files to the repository: `src/content/`
is gitignored, and the deploy refuses content that did not come from the studio. The formats below
are what the studio's documents contain (paths are where the build writes them).

### A note
In the studio's Notes collection (built to `src/content/notes/<slug>.md`; the slug is the URL):

```yaml
---
title: "Title"
description: "One or two sentences for the index, RSS and meta description."
date: 2026-12-14
tags: ["engineering"]
draft: true          # remove or set false to publish
# updated: 2027-01-02
# readingTime: "6 min"   # optional; estimated otherwise
---
```
Markdown supports footnotes (`[^1]`), tables, code blocks, blockquotes (set as pull quotes)
and images.

### A project
Projects (built to `src/content/projects/<slug>.md`) have `title`, `description`, `category`, `status`
(`active|paused|complete|archived`), `theme` (`ink|oxide|fog`), `artwork`
(`rings|bench|map|grid`; like `theme`, still in the studio's form, no longer drawn), optional `summary`, `links`, `order`, `published`, `needsContent`.
To feature it on the homepage, add its id to `selectedWork.projects` in
`src/content/pages/home.md`.

### A workbench entry
Workbench entries (built to `src/content/workbench/<slug>.md`) have `title`, `description`, `date`, `status`
(`idea|in progress|paused|abandoned|done`), optional `tags`, `links`, `draft`.

### Homepage copy
All homepage text is frontmatter in `src/content/pages/home.md`: hero greeting (optional: by
default the intro's first sentence, when it is three words or fewer, is the title and the
headline and the rest of the intro run on as one paragraph; `greeting: ""` turns that off), the
three-line headline, intro, about link, annotation (set before the study pictures), workbench
link, and the "Away from the keyboard" section. "Currently" items come from `currently` in
`src/content/pages/now.md` (they also drive the Now page).

**Away from the keyboard:** `away.visibility` is `always` (shown), `dev` (dev/review builds
only) or `hidden`. Photos without `src` render as labelled placeholder frames. Put real
photos in `public/photos/` and set `src: /photos/<file>.jpg` plus a real `alt`.
Set visibility to `dev` before launch if real photos are not in yet.

### Drafts and placeholders
- `draft: true` (notes, workbench, pages) or `published: false` (projects) hides an entry in
  production, RSS and the sitemap.
- In any Markdown body, a paragraph, heading or list item starting with `[Draft` is a
  placeholder: shown with a loud dashed style in dev, removed from production HTML.
- `currently` items with `draft: true` show in dev only.
- **Never publish invented facts, projects, stats or photos.** Unknowns stay as `[Draft: …]`.

## Design rules (summary of SPEC)

- Palette tokens in `src/styles/global.css` (SPEC §22, §24). Three grounds: **Water**
  (`--color-paper`, USGS water blue) wherever a map is; **Sheet** (`--color-land`, map paper) for
  reading, the default; **Deep** (`--color-deep`) behind project pictures. A ground is a
  full-width `.band` with `.ground-water` or `.ground-ink`, which re-point the text, rule and
  accent tokens; `BaseLayout`'s `top` prop names the ground a page opens on. Terrain studies go
  only on Water. The one accent is USGS revision purple (`--color-revision`: hover, focus,
  current page, small marks). Lichen, Rule and Contour are never text colours. The terrain draws water in the page colour from
  `src/components/terrain/render/paper.ts`; a test keeps it equal to `--color-paper`. The
  studio's `tokens.css` mirrors the palette, also tested.
- Bricolage for headings, UI, labels, dates and project titles. Newsreader for writing: body
  text, intros, and the titles of notes. Plex Mono only for code and the coordinates readout in Explore. Radius 0, no shadows, no
  gradients, no card grids. Hairlines only between rows of a list.
- Do not bring back (SPEC §21): eyebrow labels above headings, numbered sections, tracked
  capitals, arrows on links, one italic word in a headline, abstract geometric artwork,
  a label repeating the page title, cream backgrounds, terracotta accents, device frames,
  technology badges, drawings standing in for a missing screenshot. The terrain and real
  pictures of the projects are the showpieces; the rest stays plain.
- 12-column grid (`.wrap.grid`), max 1320px. Spacing scale tokens `--space-1…10`.
- Check 1440, 1280, 1024, 768, 390 and 320px widths; no horizontal overflow.

## Living Terrain

`src/components/terrain/LivingTerrain.astro` renders the homepage artwork from the studies in
`src/data/terrain/` and `public/terrain/` (produced by `terrain/pipeline/`; see
`terrain/pipeline/README.md` and `docs/TERRAIN_CONTRACT.md`).

How the JS is layered (each step is optional; without JS the build-day study's static SVG shows):
- an inline pre-paint script in the figure picks the study (`?study=<id>`, else the visitor's
  choice from sessionStorage, else the date in Maine) and points the plate and caption at it;
- `client/main.ts` (the only bundled module that loads up front, ~3 KB gzipped) wires the study
  pictures (`a[data-study-pick]`, from `StudyPicker.astro`: the one way to choose a study; Left and
  Right step through them from the keyboard), a click on the
  map as a way into Explore (mouse only), the pause button and ambient scheduling (paused off-screen, in hidden tabs and for
  `prefers-reduced-motion`);
- `client/live.ts` loads at once: lights the study for the real sky (the pre-paint script holds the
  static placeholder back, up to 3 s, so the first plate seen is the lit one) and runs the slow
  drift (one out-and-back cycle per manifest `cycleSeconds`);
- `client/slider.ts` loads once the live plate is up (not for Save-Data): the day in paper, a small
  cut-paper picture under the readout: the 24 hours around solar noon as a landscape, the sky in
  sheets that meet the horizon at the real dawns and dusks, the sun and moon as high
  as they really are at the hour shown (lifted near the horizon so a low sun still climbs clear of the land; `LIFT` in `slider.ts`), the land in the study's colours, a thread marking the hour.
  The worker pre-renders the plate every 15 min by day and every 30 at night when idle; pressing
  or dragging on the picture dissolves between the two nearest keyframes over the live plate, and
  letting go springs back to now (faster the farther it was pulled) and into the live plate. It holds the drift and the light clock
  (`lightState.scrub`) while in use and is off in Explore;
- `client/explore.ts` loads on Explore: survey point, pan/zoom, readout from `elevation.bin`;
- `client/relief*.ts` load on Relief: WebGL block model, Canvas 2D fallback.
- every study is drawn as **cut paper** (`render/cut/`): thin sheets seen from above, trimmed to an
  outline so the study lies on the page, from `layers.bin` (`terrain/pipeline/layers.py`; colours
  and sheet counts in `render/cut/studies.ts`). It runs inside the `terraced` preset; no drift;
- the default preset, `terraced` (approved Dec 2026; `?preset=sage|relief|graphic|aquatint` still
  switches), draws, for a study without a `layers.bin`, the stacked-plate relief from `render/terraced/` (six flat shelves, oblique 25° camera,
  real-sky cast shadows, biome palettes; per-study specs in `render/terraced/studies.ts`) through
  the same worker, slider and drift; Explore swaps to its plan view. `DEFAULT_PRESET` in
  `render/treatments.ts` also drives the build-time static.svg. See
  `docs/TERRAIN_CONTRACT.md` and `terrain/reference/terraced/`.

The component's interface:
`<LivingTerrain class? />`, a root `<figure class="terrain">` that fills its container, plate
aspect ratio from `--terrain-aspect` (set by the hero), caption row inside the figure. The plate
has no frame or fill and water is drawn in the page colour, so the land rises out of the page;
the page sizes the mist over its edges in Explore with `--terrain-mist-top|right|bottom|left` and keeps
Explore's controls clear of the caption with `--terrain-ui-top|right|bottom|left`.
Hero layout CSS lives in `src/pages/index.astro`, not in the component.
