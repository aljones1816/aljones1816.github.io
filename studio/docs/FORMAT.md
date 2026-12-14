# Survey Studio document format

Status: Phase A proposal (decision 7 in `docs/STUDIO_DECISIONS.md`: Markdown-first, one shared renderer).
Reference implementation: `studio/packages/render` (parser, canonical serializer, HTML renderer, validator).
Every rule in this document is exercised by the tests in `studio/packages/render/test/` and `studio/prototypes/editors/test/`.

A Survey Studio document is a UTF-8 text file:

```
---
<YAML frontmatter, §2>
---
<body: CommonMark 0.31.2 + GFM + math + directives, §3–§8>
```

The file on disk is the canonical artifact. Editors are views of it. Nothing that is in the file is ever silently dropped. Content the studio cannot render (§8) is kept verbatim and flagged.

## 1. Design rules

1. **Plain Markdown first.** A note with no components is ordinary CommonMark/GFM and renders the same on GitHub.
2. **One extension mechanism.** Structured components use *block-level generic directives* (`::name` and `:::name`). There is no inline (text) directive syntax, because `12:30`, `3:2` and `note:important` must stay literal text.
3. **Byte stability.** Opening a file and saving it unchanged writes the same bytes. After an edit, only the edited top-level blocks are rewritten, in canonical form (§10).
4. **Validate, don't guess.** An invalid component is an error the author sees. Publishing is blocked, and the source is left untouched.

## 2. Frontmatter

The frontmatter is YAML between `---` fences on the first line. The studio reads a documented subset and preserves the raw text byte for byte. Inspector edits rewrite only the lines of the key being changed (`setFrontmatterField`).

The supported subset:
- top-level `key: value`
- plain, `"double"` and `'single'` quoted scalars
- numbers, booleans and `null`
- ISO dates, which are kept as strings
- flow sequences `[a, "b"]`
- block sequences of scalars
- block sequences of flat mappings (`- label: x`)
- one level of nested mapping
- `|` and `>` block scalars
- `#` comments

Anything else (anchors, aliases, tags, flow mappings, deeper nesting) is reported as an error. The file then opens in source mode only, so nothing is lost. The schema for each collection is still defined by `src/content.config.ts`. The studio validates against the same zod schemas.

## 3. Body: base syntax

- **CommonMark 0.31.2**, complete. The reference parser passes all 652 spec examples.
- **GFM extensions:**
  - tables, including alignment and escaped `\|` inside cells
  - strikethrough: `~~x~~` (a single `~x~` is accepted on input and written as `~~x~~`)
  - task list items `- [ ]` / `- [x]`
  - footnotes `[^id]` with definitions `[^id]: …`. A reference is a footnote only if its definition exists.
  - autolink literals (`www.`, `http(s)://`, email)
  - The GFM "disallowed raw HTML" tag filter is replaced by the sanitizer (§9).
- **Smart punctuation** is applied at render time only and never written back into the source: `"x"` → “x”, `'` → ’, `--` → –, `---` → —, `...` → …. This matches the site's current Sätteri configuration.
- **Heading ids** follow github-slugger rules exactly, so existing anchors keep working.
- **Drafts:** a paragraph, list item or h2–h4 whose text starts with `[Draft` is a draft placeholder. It is rendered with `class="draft"` in dev and SHOW_DRAFTS builds, and removed from production output. This reproduces `src/lib/drafts.mjs`, byte for byte.

## 4. Math

- Math is written with `$$…$$` only:
  - inline: `$$e^{i\pi}$$`
  - display: a fenced block with `$$` alone on the opening and closing lines
- A single `$` is always literal, so `$5 and $10` needs no escaping.
- Rendering uses KaTeX with these options:
  - `output: "htmlAndMathml"` (the MathML is the accessible form)
  - `trust: false`, so `\href`, `\url` and `\includegraphics` are refused
  - `maxSize: 20`, `maxExpand: 1000`
  - errors are caught: invalid TeX becomes an error diagnostic, and the source is shown as `<code class="math-error">`
- KaTeX is loaded lazily only when a document contains math. The KaTeX stylesheet is needed only on pages with math.
- Mobile: display math scrolls horizontally inside its own box (`.math-display { overflow-x: auto }`). It never widens the page.

## 5. Code

- Fenced code blocks use the info string `lang key="value"…`.
- `title="file.ts"` wraps the block in `<figure class="code-figure">` with `<figcaption class="code-figure__name">`.
- Highlighting is done at build time by the site's existing Shiki setup (`css-variables` theme, through Astro's own highlighter).
- `excludeLangs` defaults to `["math"]`.
- In the browser preview, highlighting is optional (a `highlight` hook). Without it, the preview shows plain `<pre><code class="language-x">`, and the public build output is unchanged.

## 6. Directive syntax

There are two block-level forms:

```
::name[label]{attributes}                 leaf: one line, no body

:::name[label]{attributes}                container: a body of ordinary Markdown blocks
…Markdown blocks…
:::
```

**Name.** Matches `[A-Za-z][A-Za-z0-9_-]*`.

**Label.** Optional, `[…]`, inline Markdown. Nested brackets are allowed if balanced, or escaped with `\]`.

**Attributes.** Written as `{…}`, space-separated:

| Form | Meaning |
|---|---|
| `key=value` | bare value. Allowed characters: anything except whitespace, quotes, `=`, `<`, `>`, `` ` `` and `}`. |
| `key="value"` / `key='value'` | quoted value. Inside double quotes, `&quot;` and `&amp;` are entity escapes. |
| `key` | flag: present, with no value |
| `#id` | shorthand for `id=id` |
| `.class` | shorthand for adding a class. Repeated classes are joined. |

Attribute order is preserved.

**Fences.**
- A container opens with three or more colons and closes with a line of colons at least as long as the opening fence.
- Nested containers use a longer outer fence:
  ```
  ::::outer
  :::inner
  …
  :::
  ::::
  ```
- The serializer lengthens fences automatically when the body contains a `:::` line.
- An unclosed container runs to the end of its parent, as code fences do. This is reported as a validation error.

**Indentation.** Up to 3 spaces before the colons, as with other CommonMark block starts.

**Placement.** Directives may appear anywhere a block may, including inside list items and blockquotes. Components themselves restrict what they may contain and where they may be nested (§7).

The canonical attribute spelling, which is used only when a block is rewritten (§10):
- `id` is written as `id=value`
- a single-token class is written as `.x`
- values are bare when the bare form round-trips, and `"double-quoted"` otherwise

## 7. Components

A component is a directive whose name is in the registry (`COMPONENTS` in `packages/render/src/components.ts`). The registry is the single source of truth for:
- the editor's insert menu and inspector forms
- the validator
- the renderer

**Common rules:**
- **Images.** "Image" means a Markdown image `![alt](src "title")`. Images in a component must be in the leading paragraph(s). They may be separated by soft line breaks.
- **Captions.** In figure, compare and gallery, the caption is the trailing paragraph(s). A caption may contain only paragraphs.
- **Alt text.** An image without alt text is a warning everywhere. The editor asks for it. For images from the studio's media library (`/media/<id>/<width>.<ext>`) it is an error: the studio will not publish them without alt text (PUBLISHING.md §3).
- **Library images.** `![alt](/media/<16-hex id>/<width>.<ext>)` points at a derivative published under `public/media/<id>/`. The renderer adds `width`, `height`, `srcset` (all widths of that image) and `sizes` (from the component layout) when the media manifest is known; otherwise it writes a plain `<img>`.
- **Nesting.** A container component may not be nested inside another component, and an `inset` body or a `fieldnote` may contain only plain Markdown blocks.
- **Unknown attributes** are a warning. They are preserved in the source and ignored by the renderer.
- **Layout classes.** `layout=wide|full` adds `layout--wide` / `layout--full`. These classes break the block out of the 53ch measure (CSS in `packages/render/styles/components.css`). On screens narrower than 600px every layout is single-column and full-width within the page margins.
- **Severity.** "Error" blocks publishing. "Warning" is shown but does not block.

### 7.1 `figure`: image with caption

| | |
|---|---|
| Kind | container |
| Label | none |
| Attributes | `layout` = `normal` (default) \| `wide` \| `full`<br>`credit` = text |
| Content | exactly one image, then optional caption paragraphs |
| Errors | more or fewer than one image; non-paragraph content in the caption |
| Warnings | missing alt text |
| HTML | `<figure class="figure figure--wide layout--wide"><img …><figcaption>Caption <span class="credit">…</span></figcaption></figure>` |
| Mobile | full-width within margins at every layout |
| Accessibility | native `figure`/`figcaption` association. The credit is visible text, not a `title`. |

```
:::figure{layout=wide credit="Alan Jones"}
![Granite ledge with lichen](/media/ledge.jpg)

A wide figure with a credit.
:::
```

### 7.2 `compare`: two images side by side

| | |
|---|---|
| Kind | container |
| Label | none |
| Attributes | `layout` = `normal` \| `wide` (default) |
| Content | exactly two images (their titles become the labels), then an optional caption |
| Errors | not exactly two images; non-paragraph content in the caption |
| Warnings | missing alt text |
| HTML | `<figure class="compare …"><div class="compare__pair"><figure class="compare__item"><img><figcaption class="compare__label">Before</figcaption></figure>…</div><figcaption>…</figcaption></figure>` |
| Mobile | stacked vertically below 600px, in source order |
| Accessibility | each image keeps its own alt text. Its label is a real `figcaption`, so it is not conveyed by position alone. |

```
:::compare
![The pipeline before the rewrite](/media/before.png "Before")
![The pipeline after the rewrite](/media/after.png "After")

Retry handling, before and after.
:::
```

### 7.3 `gallery`: grid of photographs

| | |
|---|---|
| Kind | container |
| Label | none |
| Attributes | `layout` = `normal` \| `wide` (default) \| `full`<br>`columns` = `2` \| `3` (default) \| `4` |
| Content | two or more images, then an optional caption |
| Errors | fewer than two images |
| Warnings | more than 24 images; missing alt text |
| HTML | `<figure class="gallery gallery--cols-3 …"><ul class="gallery__grid" role="list"><li><img loading="lazy" …></li>…</ul><figcaption>…</figcaption></figure>` |
| Mobile | 2 columns below 600px, with square crops (`object-fit: cover`) |
| Accessibility | list semantics (`role="list"` survives `list-style: none` in Safari). Every image is announced with its alt text. |

### 7.4 `inset`: image beside prose

| | |
|---|---|
| Kind | container |
| Label | none |
| Attributes | `side` = `left` (default) \| `right`<br>`size` = `third` (default) \| `half` |
| Content | a first paragraph containing exactly one image (its title becomes the caption), then prose: paragraphs, lists, blockquotes, h3+ |
| Errors | no leading image paragraph; no prose; disallowed blocks |
| Warnings | h2 inside an inset; missing alt text |
| HTML | `<div class="inset inset--right inset--half"><figure class="inset__media"><img><figcaption>…</figcaption></figure><div class="inset__body">…</div></div>` |
| Mobile | the image stacks above the prose. It never floats below 600px. |
| Accessibility | reading order is image then prose, in both the DOM and the visual order |

### 7.5 `pullquote`: display quotation

| | |
|---|---|
| Kind | container |
| Label | none |
| Attributes | `cite` = text<br>`excerpt` (flag) |
| Content | 1–3 paragraphs |
| Errors | empty; non-paragraph content |
| Warnings | more than three paragraphs |
| HTML | `<figure class="pullquote" [aria-hidden="true"]><blockquote><p>…</p></blockquote><figcaption>cite</figcaption></figure>` |
| Mobile | inherits the site's blockquote treatment: 1.32em italic with an oxide rule. Wraps naturally. |
| Accessibility | `excerpt` marks a quote that repeats body text. It is hidden from assistive technology so it is not read twice. Without `excerpt` it is a normal quotation with an associated caption. |

A plain Markdown `>` blockquote is still styled as a pull quote by the existing site CSS. `:::pullquote` adds attribution and the excerpt semantics.

```
:::pullquote{cite="Make Retries Safe" excerpt}
If the answer is uncertain, that's the thing to fix first.
:::
```

### 7.6 `fieldnote`: marginal annotation (aside, update, correction)

| | |
|---|---|
| Kind | container |
| Label | optional heading; defaults to the kind's name |
| Attributes | `kind` = `note` (default) \| `update` \| `correction` \| `aside`<br>`date` = `YYYY-MM-DD` |
| Content | any Markdown blocks except components |
| Errors | empty; nested components; bad date |
| Note | the default label is `Field note`, `Update`, `Correction` or `Aside` according to `kind` |
| HTML | `<aside class="fieldnote fieldnote--update" aria-label="Update"><p class="fieldnote__label">Update <time datetime="2026-12-14">2026-12-14</time></p>…</aside>` |
| Mobile | within the measure, with a left rule. Never floated into a margin on phones. |
| Accessibility | a labelled `aside` landmark, so it can be skipped. The date is machine-readable. |

### 7.7 `chart`: static chart from a table

| | |
|---|---|
| Kind | container |
| Label | **required**: the chart title |
| Attributes | `type` = `bar` \| `column` \| `line` \| `area` \| `scatter` (**required**)<br>`x` = column name<br>`y` = comma-separated column names<br>`unit`<br>`y-min`, `y-max` = numbers<br>`layout` = `normal` (default) \| `wide` |
| Content | exactly one GFM table, then optional caption paragraphs |
| Errors | missing title or type; no table or more than one; unknown `x`/`y` column; non-numeric values; more than 500 rows or 6 series; scatter without numeric x |
| HTML | `<figure class="chart chart--column"><figcaption><span class="chart__title">…</span> caption</figcaption><svg class="chart__svg" role="img" aria-labelledby="…-t …-d"><title>…</title><desc>…</desc>…</svg><details class="chart__data"><summary>Data</summary><table>…</table></details></figure>` |
| Mobile | the SVG scales to the width (viewBox). The data table is in a disclosure with a 44px summary target. |
| Accessibility | the SVG has a title and a generated text description (range, extremes, trend). The full data stays in the page as a real table. Series colours come from CSS classes (`chart__s1…6`), never from the document. Every mark has a `<title>` tooltip. |

Numbers accept a sign (including `−`), thousands separators (`,` and thin/no-break spaces), exponents and a trailing `%`. Empty cells and `—` are gaps; anything else non-numeric is an error.

```
:::chart[On-call pages per month]{type=column x=month y=pages unit=pages}
| month | pages |
| --- | --- |
| Jan | 41 |
| Feb | 37 |

Pages dropped once retries became safe.
:::
```

### 7.8 `terrain`: Living Terrain contour study

| | |
|---|---|
| Kind | leaf |
| Label | optional caption; defaults to the study's caption from `src/data/terrain/<id>.json` |
| Attributes | `study` = id (**required**, `[a-z0-9-]+`)<br>`layout` = `normal` \| `wide` (default) \| `full` |
| Errors | missing or unknown study (checked against the resolver) |
| HTML | `<figure class="terrain-embed terrain-embed--wide layout--wide" data-study="…"><img src="/terrain/<id>/static.svg" alt="…" loading="lazy"><figcaption>…</figcaption></figure>` |
| Mobile | static SVG plate scaled to the width. The interactive study is not embedded. |
| Accessibility | the alt text comes from the study's description |

```
::terrain[Mount Desert Island from the north]{study=mount-desert-island-01}
```

### 7.9 `project` and 7.10 `article`: reference cards

| | |
|---|---|
| Kind | leaf |
| Label | optional; overrides the title on the card |
| Attributes | `project`: `id` (**required**, a project file name)<br>`article`: `slug` (**required**, a note slug) |
| Errors | missing or unknown id/slug (checked against the content collections) |
| HTML | `<aside class="ref-card ref-card--project" aria-label="Project"><a class="ref-card__link" href="/projects/rep-rat"><span class="ref-card__kind">Project</span><span class="ref-card__title">…</span><span class="ref-card__desc">…</span></a></aside>` |
| Mobile | full-width card. The whole card is one link target. |
| Accessibility | a single link whose accessible name includes the kind and the title. It is labelled as an aside. |

```
::project{id=rep-rat}
::article[Read: Make Retries Safe]{slug=make-retries-safe}
```

## 8. Unknown directives and raw HTML: never silently dropped

**Unknown directive** (any name not in the registry, e.g. `:::unknown-widget{foo=bar}` or `::mystery-embed{x=1}`):
- **Source:** preserved exactly, through every editor and every save. The block is byte-identical unless its own content is edited.
- **Editor:** shown as a hatched "unsupported, preserved" block. A container's body stays editable.
- **Validation:** an **error** (`Unsupported block "name"…`), so it cannot be published by accident.
- **Render:** `<div class="directive-unsupported" data-directive="name">…body…</div>` (a `<p>` for leaves), so the preview shows where it is.

**Raw HTML** (CommonMark HTML blocks and inline HTML) is preserved verbatim in the source in every case. At render time:

| Policy | Used for | Behaviour |
|---|---|---|
| `sanitize` (default) | every collection, on the site and in the studio | allowlist rebuild (§9). Anything removed is an **error** ("HTML removed from the published page…"): publishing is blocked, and the site build fails outside `astro dev`. `pages` use the `pages` profile, which also allows `<span class="swatch" style="background:#RRGGBB">` (the colophon's swatches). Each value must match its pattern exactly. |
| `escape` | optional strict mode | shown as text |
| `trusted` | the CommonMark conformance tests only | passed through. Never used for site content (REVIEW_SECURITY SEC-03). |

HTML comments are kept in the source and never rendered. They are committed to the public repository, so the publish checks list them (and `[Draft…]` placeholders) with line numbers as a warning.

## 9. Sanitizer policy

- **Method.** The sanitizer tokenizes and rebuilds. It never edits the input string in place. Output tag and attribute names come only from the allowlists. Every text run and attribute value is entity-decoded and then re-escaped. Unclosed elements are closed at the end of the fragment, so raw HTML cannot break out of its block.
- **Elements:**
  - inline: `a abbr b bdi bdo br cite code data del dfn em i ins kbd mark q rp rt ruby s samp small span strong sub sup time u var wbr`
  - block: `blockquote caption dd details div dl dt figcaption figure h2–h6 hr img li ol p pre summary table tbody td tfoot th thead tr ul`
- **Attributes:**
  - global: `title lang dir`
  - per element: `a[href hreflang]`, `img[src alt width height]`, `time[datetime]`, `td/th[colspan rowspan align]`, `th[scope]`, `ol[start reversed type]`, `q/blockquote[cite]`, `del/ins[cite datetime]`, `details[open]`
  - `class`, `id`, `style`, `on*` and every other attribute are removed
- **URLs:**
  - `href`: `http`, `https`, `mailto`, `tel` or relative
  - `src`: `http`, `https` or relative
  - other schemes (`javascript:`, `data:`, `vbscript:`, obfuscated variants) drop the attribute
  - scheme detection runs after entity decoding and after stripping control characters and whitespace
- **Dropped with their content:** `script style textarea title xmp iframe noembed noframes noscript plaintext template svg math object select option`. Other disallowed elements are unwrapped (their text is kept).
- **Markdown links and images** go through the same URL policy.
- **Verification** (`packages/render/test/sanitize.test.ts`):
  - 69 vectors through the full renderer and 49 through the raw sanitizer
  - covers the OWASP/PortSwigger classics: event handlers, `javascript:`/`vbscript:` with entity and whitespace obfuscation, `<svg><script>`, mXSS namespace confusion (`<math><mglyph>`), `<noscript>`/`<template>` tricks, unclosed tags, comment breakouts, `srcdoc`, `formaction`, `xlink:href`
  - a 500-case generated fuzz corpus
  - outputs are parsed by real Chromium (Playwright) and every element and attribute is checked against the policy, with dialog detection

## 10. Canonical form and preservation

**Preservation.** Each top-level block remembers its source text and the whitespace that followed it. When a document is serialized:
- An unchanged block (re-parsing its source gives the same node) is written byte for byte.
- An edited or new block is written in canonical form.
- A separator is reused only while the same block still follows. Otherwise blocks are separated by one blank line.
- Where a preserved block meets a re-serialized one, the junction is re-parsed. For example, two adjacent `-` lists would merge, so the second list switches marker.

Consequently, **open → save without edits is byte-identical** for every file in the repository and the corpus.

**Canonical form** (what an edited block looks like). Source style is preserved where CommonMark offers a choice. Recorded and kept are:
- `*` vs `_`
- list markers and `)` delimiters
- setext vs ATX headings
- fence characters and lengths
- indented code
- hard-break style
- link title quotes and `<…>` destinations
- thematic-break spelling
- entity spelling (in the source editor)

The following normalizations apply only to blocks that are edited (tested in `roundtrip.test.ts`, "known canonical normalizations"):

| Input | Canonical |
|---|---|
| Unneeded escapes: `\#` mid-line, `1\.` mid-paragraph, `\|` outside tables, `\[` that cannot form a link, `\\` before a space | unescaped |
| Table cell padding `\| a   \|` | `\| a \|` (delimiter row kept) |
| Ordered list numbering `1. 1. 1.` | renumbered `1. 2. 3.` from the start number |
| Single-tilde strikethrough `~x~` | `~~x~~` |
| Attribute quoting `{a='q'}` | `{a=q}`; `id`/class canonical spelling (§6) |
| More than two trailing spaces for a hard break | exactly two |
| Several blank lines between blocks | one |
| Entity references in rich-text-edited paragraphs (`&copy;`) | the character (`©`). The source editor keeps them. |
| `***x***` / `**_x_**` nesting after a rich edit | emphasis outermost (`<em><strong>`), which is how CommonMark reads `***x***` |
| Shortcut/collapsed reference whose label no longer matches its text | full reference `[text][label]` |

**Invariants**, all tested:
- `parse(serialize(ast)) ≡ ast`
- `serialize` is idempotent
- the rendered HTML of an edited document equals the HTML of its canonical form
- 652/652 CommonMark examples round-trip semantically

## 11. Rendering contract

`renderMarkdown(body, options)` returns `{ html, headings, diagnostics, … }`. It runs unchanged in:
- Node (Astro build, through the `markdown.processor` adapter `@survey-studio/render/astro`)
- Workers
- the browser (studio preview)

Only two hooks differ between environments:
- `highlight`: Shiki at build time, optional in preview
- `resolvers`: content-collection lookups

With the same hooks, preview HTML equals public HTML. This is proved by building the full site with the reference renderer in place of Sätteri and diffing `dist/`: identical in both drafts and production modes.
