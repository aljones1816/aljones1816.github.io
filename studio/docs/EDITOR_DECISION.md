# Editor decision (Phase A)

**Recommendation.** Build the Survey Studio editor on the **ProseMirror core packages, used directly** (MIT, 12 packages in total), together with **our own Markdown↔ProseMirror converter** and **our own parser, serializer and renderer** (`@survey-studio/render`, whose only runtime dependency is KaTeX). Use **vanilla TypeScript with no framework**.

For source mode, ship the **textarea with our own highlighting overlay** in v1. Keep CodeMirror 6 as the documented upgrade path if long-document source editing on phones proves too slow (§5).

Do not use Tiptap or Milkdown. Both were built as baselines and measured. They add 46 and 173 packages respectively, and both lose or alter content in our format.

Everything below was measured in this repository:
- Unit tests: `studio/prototypes/editors/test/`, `studio/packages/render/test/`.
- Browser measurements: `studio/prototypes/editors/scripts/perf.cjs`, `scripts/mobile.cjs`.
- Raw results: `studio/prototypes/editors/test/results/*.json`.

## 1. Candidates

| | A. Direct ProseMirror (recommended) | B. Tiptap 3 (baseline) | C. Milkdown 7 (baseline) |
|---|---|---|---|
| What it is | prosemirror-model/state/view/transform/history/keymap/inputrules/commands/schema-list + our converter (`src/pm/`) | `@tiptap/core`, `starter-kit`, `markdown` (marked), `extension-table`, `-list`, `-image` + a custom directive tokenizer | `@milkdown/kit` (commonmark + gfm presets, history) + `remark-directive` + `$node` definitions |
| Markdown pipeline | ours (one parser for the editor, the renderer and the validator) | marked (a second, different Markdown dialect) | remark/micromark (a third dialect) |
| Paid parts used | — | none (Tiptap Pro not used) | — |
| Licence | MIT ×12 | MIT ×46 | MIT ×169, ISC, BSD-2, BSD-3, MPL-2.0/Apache-2.0 (DOMPurify) |
| Maintenance (latest publish) | prosemirror-view 1.44.4 (2026-12-14), model 1.25.13 (2026-11) — single maintainer (Marijn Haverbeke), 10-year track record, funded | 3.35.2 (2026-12-07), company-backed | 7.25.0 (2026-12-09), small team; `remark-directive` last published 2025-02 |

All three run on the same `prosemirror-view` (1.44.4). The differences are in the layers above it.

## 2. Fidelity (Vitest + happy-dom, `test/fidelity.test.ts`, `test/pm.test.ts`)

The corpus is 15 documents:
- the 4 real notes and the typography specimen
- the 7 site pages
- `corpus/gfm.md` (every GFM feature)
- `corpus/directives.md` (every component)
- `corpus/edge-cases.md` (nested lists, `1)` lists, `*` bullets, loose lists, both hard-break styles, escapes, entities, inline and block HTML, an HTML comment, an iframe, an unknown container and an unknown leaf, a multi-paragraph footnote)

Each document goes Markdown → editor document → Markdown.

For the baselines only, the comparison forgives:
- a missing final newline
- the blank line after the frontmatter

| Open → save, no edits (15 docs) | A. Direct PM | B. Tiptap | C. Milkdown |
|---|---|---|---|
| Byte-identical | **15/15** | 8/15 | 8/15 |
| Same document (parse tree equal) | **15/15** | 10/15 | 13/15 |
| Same rendered HTML | **15/15** | 10/15 | 14/15 |
| Stable on second round trip | 15/15 | 15/15 | 15/15 |

What the baselines change, from `test/results/fidelity.json`:

**Tiptap: content loss**
- Footnotes become literal text (`\[^1\]`), so every footnote in the specimen is destroyed.
- Entities are double-escaped (`&copy;` → `&amp;copy;`), which changes the visible text.
- Math is corrupted: `\int` → `\\int`, and `\,` is lost.
- Link reference definitions are deleted (references are inlined).
- Raw `<span style>` in the colophon table is mangled.
- `1)` lists, `*` bullets and setext headings are rewritten.
- `[Draft…]` placeholders are escaped. Rendering is unchanged, but every draft line shows up as an edit.

**Milkdown**
- The code-block `title="…"` meta is dropped (content loss).
- `$$` math has no node. It survives as text but is no longer math.
- Reference definitions are inlined.
- Every directive attribute is re-quoted.
- `---` becomes `***`.
- Tables are re-padded, so whole tables show up as diffs.
- Mailto links are rewritten as autolinks.
- Several escapes are dropped, and `\\` → `\`, which changes the meaning.

**Direct PM.** Unedited blocks are emitted from their remembered source, which makes them byte-identical.

When every block is forcibly re-serialized (as if the author had edited all of them), the output is:
- semantically identical, with identical rendered HTML
- idempotent
- equal to our canonical form except for entity spelling (`&copy;` → `©` in rich-edited blocks; FORMAT.md §10)

Editing tests (`test/pm-editing.test.ts`, 24 tests):
- An edit rewrites only the edited block (a one-line diff on a real note).
- Deleting the paragraph between two `-` lists does not merge them: the junction check switches the second list to `*`.
- Unknown directives and raw HTML survive edits around and inside them.
- Every slash-menu template inserts valid Markdown that passes validation.
- The figure layout control rewrites only `{layout=wide}`, and undo restores it.
- The pull quote attribution sets `cite`.

## 3. Undo across rich ↔ source ↔ rich

The rich `EditorState` is never discarded:
- **Leaving source mode** applies the edited Markdown as one transaction that replaces only the changed top-level blocks (`findDiffStart`/`findDiffEnd`). That transaction is closed as its own history event. Untouched block nodes keep object identity, which the test checks.
- **In source mode**, undo uses the textarea's snapshot stack first and then falls through to the ProseMirror history.

The result is that one sequence of undos works in either mode. Tested in happy-dom:
- type in rich → edit in source → back to rich
- undo gives the pre-source text, then undo gives the original bytes; redo ×2 restores both
- switching to source and undoing twice walks the same history

The same sequence is checked again in Chromium on the 25k-word document (`undoAcrossModes: true`).

Tiptap and Milkdown were not given a source mode. Doing so would mean replacing the whole document from Markdown, with the same diff-apply logic we already have, but through a second parser that disagrees with ours.

## 4. Performance (Playwright, Chromium 1.63, 25,224-word document, median of 3 runs)

**Method**
- The document is the 4 notes, the directive sheet and the specimen, repeated: 160 KB, 953 top-level blocks and 154 images.
- 80 characters are typed at the end of a paragraph in the middle of the document.
- Keystroke-to-paint is measured as `keydown.timeStamp` → `requestAnimationFrame` → the next task (≈ after paint).
- Serialization is the cost of producing Markdown for the edited document.
- "Mobile" means Pixel 7 emulation with 4× CPU throttling.

| Desktop | A. Direct PM | B. Tiptap | C. Milkdown | Textarea + overlay | CodeMirror 6 |
|---|---|---|---|---|---|
| Load (parse + first render) | **159 ms** | 293 ms | 274 ms | 12 ms | 92 ms |
| Keystroke→paint p50 / p95 | 8.1 / 11.6 ms | 7.8 / 13.1 ms | 8.9 / 14.1 ms | 10.5 / 15.0 ms | 12.2 / 19.2 ms |
| Serialize after edit | **1.6 ms** (18.4 ms if every block is edited) | 5.2 ms | 30.7 ms | — | — |
| Rich→source / source→rich | 84 / 87 ms | — | — | — | — |

| Mobile emulation, 4× throttle | A. Direct PM | B. Tiptap | C. Milkdown | Textarea + overlay | CodeMirror 6 |
|---|---|---|---|---|---|
| Load | **586 ms** | 1569 ms | 1355 ms | 60 ms | 281 ms |
| Keystroke→paint p50 / p95 | 75 / 103 ms | **39 / 63 ms** | 76 / 104 ms | 56 / 77 ms | 30 / 44 ms |
| Serialize after edit | **10 ms** (84 ms full) | 32 ms | 196 ms | — | — |
| Rich→source / source→rich | 327 / 457 ms | — | — | — | — |

**Reading the numbers**
- **Desktop.** All candidates paint a keystroke within one frame.
- **Serialization.** Serialization is debounced (400 ms, then `requestIdleCallback`), so it never blocks a keystroke. Its cost scales with the number of edited blocks: per-block results are cached by ProseMirror node identity.
- **Emulated mobile typing.** Direct PM and Milkdown share raw `prosemirror-view`, and both sit at ~75 ms p50. Tiptap is ~40 ms faster.
  - Without Android emulation, at the same 4× throttle, the gap shrinks to 31–38 ms (Tiptap) vs 41–45 ms (PM). The difference is therefore in Android-specific input paths, not in our code: our JavaScript per keystroke is ~2–3 ms of `dispatchTransaction`, from a CPU profile.
  - Desktop Chromium with an Android user agent does not reproduce Android IME input, which uses composition events rather than key events. **Treat the mobile latency figures as indicative. A real-device check on Android Chrome and iOS Safari is required in Phase B.** WebKit is not installed here, so iOS was not tested at all.
- **Mode switching** costs 0.3–0.5 s at 25k words on a throttled phone. That is acceptable for an explicit toggle, but a Phase B optimisation (parse only the changed line range) is noted.

**Mobile sanity** (`scripts/mobile.cjs`, Pixel 7 emulation, 17/17 checks passed)
- no horizontal overflow in rich mode, in source mode, or in the rendered components at 412 px and 1400 px
- the slash menu opens on `/`, fits the viewport, has 48 px items, filters as you type, and inserts on tap
- node-view controls are ≥ 32 px (WCAG 2.5.8 needs 24 px)
- the source toggle works by tap, and the highlight overlay wraps identically to the textarea
- a source edit appears in rich mode
- compare and inset stack on phones, and wide figures break out on desktop
- no page errors

Screenshots: `test/results/mobile-pm-*.png`, `components-*.png`.

## 5. Source mode: textarea + overlay vs CodeMirror 6

`src/shared/source.ts` (246 lines) is:
- a native `<textarea>` over a line-by-line highlighted `<div>`
- line highlights cached by (fence state, text), with only changed line elements rewritten
- the overlay width synced to the textarea's client width, so the two wrap identically
- its own snapshot undo that falls through to ProseMirror history

**What the textarea gives:** native mobile text input (IME, autocorrect, dictation, selection handles), spellcheck, accessibility and find-in-page for free. It adds 2 KB gzip and zero packages.

**What we lose compared with CodeMirror** (24 packages, 202 KB gzip with lang-markdown, which pulls in the HTML, CSS and JS grammars):
1. **Virtualised rendering.** On a throttled phone at 25k words, p50 is 56 ms vs 30 ms. The overlay lays out every line; CodeMirror renders only the viewport.
2. **A real incremental parser.** Our highlighter is a line-based approximation. It is right for fences, headings, directives, lists, quotes, tables and inline marks, but it does not handle cases such as multi-line inline constructs or lazy continuations.
3. **Editing affordances:** multiple cursors, bracket matching, folding, search panel with regex, rectangular selection, auto-indent of list continuations, and a lint/diagnostic gutter. The validator's diagnostics would need our own markers.
4. Programmatic changes reset native textarea undo. This is solved with our own stack, at the cost of coarser 1-second grouping.

**Verdict.** For writing prose in Markdown, the textarea's native input quality matters more than code-editor features. Ship the textarea.

Migrate to CodeMirror if real-device testing shows long-note source typing above ~50 ms on target phones, or if diagnostics-in-gutter becomes a requirement. The `SourceEditor` interface (`value`, `undo`, `redo`, `focus`) is small enough to swap.

## 6. Dependencies: what we keep, and why not build it

Transitive package counts come from isolated `npm install`s (lockfile entries). Sizes are isolated Vite builds, minified and gzipped (`scripts/bundle-sizes.mjs`, `test/results/bundle-sizes.json`).

| Option | Packages | JS gzip |
|---|---|---|
| **A. Direct PM editor + textarea source** (includes our parser/serializer) | **12** | **105 KB** |
| **Our renderer** `@survey-studio/render` | **2** (katex, commander) | 34 KB + KaTeX 75 KB (lazy, only when math is present) |
| B. Tiptap editor | 46 | 173 KB |
| C. Milkdown editor | 173 | 148 KB |
| CodeMirror 6 + lang-markdown | 24 | 202 KB |
| unified renderer (remark-parse, -gfm, -directive, -math, -rehype, rehype-raw, -sanitize, -katex, -stringify) | 119 | — |
| prosemirror-markdown (the usual PM converter, *not* used) | 10 (incl. markdown-it, PSF-2.0 punycode) | — |
| React + ReactDOM (*not* used) | 3 | ≈60 KB (typical; not measured here) |

**Recommended total: 14 runtime packages** (12 ProseMirror + KaTeX + commander), all MIT.

Shiki is reused from the site's existing Astro install at build time and adds nothing new.

| Kept dependency | Why not build it |
|---|---|
| ProseMirror core (model, state, view, transform, history, keymap, inputrules, commands, schema-list + orderedmap, rope-sequence, w3c-keyname) | Cross-browser `contenteditable` (IME and composition, Android and iOS selection quirks, DOM-change reading, mapping positions through concurrent changes) is a decade of browser-bug work. Building it ourselves is not reasonable, as the brief agreed. The core is small (≈70 KB gzip), MIT, maintained, and has no further dependencies. |
| KaTeX | TeX layout and font metrics plus MathML generation are a specialist typesetting engine. A rewrite would be years of work and worse. One dependency (commander, CLI only, never bundled). Loaded lazily. |
| Shiki (already in the site via Astro) | Hundreds of TextMate grammars and themes. We reuse Astro's highlighter at build time (`@astrojs/internal-helpers/shiki`), so the output matches today's byte for byte and no new package is added. |
| CodeMirror (deferred, not in v1) | Only if §5's thresholds are crossed. A virtualised code editor is not worth building for a prose tool. |

| Built ourselves instead | Replaces | Evidence it is good enough |
|---|---|---|
| CommonMark + GFM + directives + math parser (`block.ts`, `inline.ts`, ~1,900 lines) | remark/micromark/mdast (≈100 packages) or markdown-it/marked | 652/652 CommonMark 0.31.2 examples; full-site build byte-identical to Sätteri |
| Canonical serializer with block preservation | remark-stringify, prosemirror-markdown | 652/652 spec round trips; 15/15 corpus documents byte-identical; idempotent |
| Markdown↔PM converter (`convert.ts`, 323 lines) | prosemirror-markdown + markdown-it | §2 |
| HTML renderer and components | remark-rehype, rehype-stringify, custom rehype plugins | site parity (above) |
| Sanitizer (`sanitize.ts`, 180 lines) | rehype-sanitize / DOMPurify | 118 XSS vectors and a 500-case fuzz corpus checked by real Chromium against the policy (FORMAT.md §9) |
| Charts (static SVG) | a charting library | 5 types, validation, accessible description and table |
| YAML-subset frontmatter | js-yaml / yaml | covers all current content; anything else is an error, falling back to source mode |
| Slugger, entity table | github-slugger, character-entities | parity tests against both (dev-only dependencies) |
| Slash menu, node views, input rules, mode controller, textarea highlighter | Tiptap/Milkdown plugins, CodeMirror | the editing tests and the 17 mobile checks |

The dev-only dependencies are vitest, happy-dom, vite, commonmark-spec, github-slugger and character-entities (the last two for parity tests). They never ship.

## 7. React or vanilla TypeScript?

**Vanilla TypeScript.**
- The editor surface is ProseMirror's own view plus a few dozen DOM nodes: node-view bars, the slash menu and the textarea. All of these are imperative by nature, and ProseMirror node views must manage their own DOM anyway. React would add a reconciliation layer between ProseMirror and the DOM (the main source of Tiptap/React bugs: node views rendered through portals, double-rendered selections) and 3 packages and ~60 KB.
- The rest of the studio (file list, frontmatter inspector, publish flow) is a handful of forms. Native form elements, `<dialog>`, and a small `h()` helper or `<template>` cloning cover them.
- If the shell later grows complex enough to want components, a 3 KB option (Preact or a small signals library) can be added for the shell only. The editor core stays framework-free either way.

## 8. Shared renderer: approach, site changes and risks

**Approach.** `@survey-studio/render` exposes `renderMarkdown(body, opts)`, which is pure TypeScript with no Node or DOM APIs. It runs in the browser preview, in Node and in Workers. `@survey-studio/render/astro` adapts it to Astro 7's `markdown.processor` interface.

**Proof.** The real site was built with our renderer in place of Sätteri, and `dist/` was compared with Sätteri's output. The two are identical in both modes:
- drafts (`SHOW_DRAFTS=true`, 14 pages)
- production (13 pages)

The comparison covers every output file: HTML, RSS and assets (80 / 79 files). It was re-run after the final changes.

**Site changes** (applied in Phase D; see `studio/docs/PUBLISHING.md` §1 for the parity evidence):
1. `astro.config.mjs`: replace `markdown.processor: satteri({ hastPlugins: [draftsPlugin({ show: SHOW_DRAFTS })] })` with `studioMarkdown({ drafts: { show: SHOW_DRAFTS }, trustedCollections: ["pages"] })`. Keep `shikiConfig` as it is.
   - The drafts plugin is subsumed (`src/lib/drafts.mjs` keeps `SHOW_DRAFTS`).
   - `@astrojs/markdown-satteri` can then be removed.
   - Prerequisite: the package must be importable from the site, either as a workspace or by moving `studio/packages/render` to `packages/render` in the repository.
2. `src/styles/global.css`: add `studio/packages/render/styles/components.css`. It uses only existing tokens, and existing notes are unaffected because they contain no components.
3. KaTeX CSS (`katex/dist/katex.min.css`) only on pages whose rendered HTML contains `class="katex"`, for example through a `hasMath` flag in the note layout.
4. The content collection resolvers (projects, notes, terrain JSON) are passed to `studioMarkdown({ resolvers })` so that `::project`, `::article` and `::terrain` cards resolve at build time.

**Risks**
- `@astrojs/internal-helpers/shiki` is an internal Astro API. It is pinned through Astro's own version. A breaking change would surface in the parity build. The fallback is `shiki` directly with the same `css-variables` theme.
- The Astro `collection` metadata is only populated under an experimental flag, so the adapter derives the collection from `fileURL` (`/src/content/<name>/`).
- Relative images in Markdown (`./img.jpg`) are not passed through Astro's image pipeline by our processor (`localImagePaths` is returned empty). Studio uploads should use `/media/…` public paths. Supporting optimised local images is a Phase B task.
- We own a Markdown parser. This is mitigated by the spec suite, the corpus and site parity tests in CI. New CommonMark versions are rare (0.31.2 is from 2024).
- Mobile performance is measured in emulation only (§4). Real-device testing is a Phase B gate.

## 9. What was built (all under `studio/`)

- `packages/render/`: the format implementation (FORMAT.md), Astro adapter, component CSS (`styles/components.css`) and 1,520 tests.
- `prototypes/editors/src/pm/`: the recommended editor:
  - `schema.ts`, `convert.ts`
  - `editor.ts`: plugins, node views for figure/compare/gallery/chart (layout control), pull quote (cite field) and fieldnote, cards for leaf directives, the unknown-directive block, and the slash menu wiring
  - `modes.ts`: the rich/source controller
- `prototypes/editors/src/shared/`: `slash.ts` (works in any PM editor), `source.ts` (textarea + overlay), `codemirror.ts` (comparison)
- `prototypes/editors/src/tiptap/`, `src/milkdown/`: the baselines
- `prototypes/editors/index.html`: a side-by-side app (`npm run dev -w @survey-studio/editor-prototypes`, `?editor=pm|tiptap|milkdown|textarea|codemirror&doc=specimen|long`)
- `prototypes/editors/test/`: 114 tests
- `prototypes/editors/scripts/`: `perf.cjs`, `mobile.cjs`, `bundle-sizes.mjs`, `summarize-perf.cjs`
