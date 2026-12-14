---
title: "Colophon"
description: "How alanjones.dev is made: typography, colour, technology, terrain data and accessibility."
updated: 2026-12-14
---

This site is a small, permanent place to keep work, writing and interests. It is built to last a long time with very little maintenance: static pages, a few typefaces, no tracking.

## Typography

Three typefaces, each with one job.

- **Newsreader**, by Production Type, is the editorial serif: headlines, article text and the occasional italic. Its optical-size axis lets the same family work at 96px and at 17px.
- **Bricolage Grotesque**, by Mathieu Triay, is the functional sans: navigation, project titles, short descriptions. Heavy weights are kept for project identities.
- **IBM Plex Mono**, by Mike Abbink and Bold Monday for IBM, is for annotation: dates, figure labels, section numbers and metadata.

All three are released under the SIL Open Font License and are self-hosted, so the site makes no requests to font services. Only the Latin subsets a page needs are downloaded.

## Colour

The palette is light, warm and slightly cool, taken from limestone, lichen, deep water and iron oxide.

| | Name | Hex | Use |
|---|---|---|---|
| <span class="swatch" style="background:#F1EFE6"></span> | Limestone | `#F1EFE6` | Page background |
| <span class="swatch" style="background:#263D41"></span> | Deep Ink | `#263D41` | Headings, dark panels |
| <span class="swatch" style="background:#84998B"></span> | Lichen | `#84998B` | Contours, secondary graphics |
| <span class="swatch" style="background:#B74D34"></span> | Oxide | `#B74D34` | Markers and editorial marks |
| <span class="swatch" style="background:#D2D9CB"></span> | Fog | `#D2D9CB` | Secondary surfaces |
| <span class="swatch" style="background:#E7E8DE"></span> | Terrain Paper | `#E7E8DE` | Terrain artwork ground |
| <span class="swatch" style="background:#46534F"></span> | Graphite Green | `#46534F` | Body text |
| <span class="swatch" style="background:#56685D"></span> | Muted Ink | `#56685D` | Annotations |
| <span class="swatch" style="background:#A8ADA4"></span> | Survey Rule | `#A8ADA4` | Fine rules |

Two tones were adjusted for contrast. Muted Ink was darkened from `#65786D` to `#56685D` so small annotations pass WCAG AA on the page background (5.2:1). Oxide text, and the oxide field behind the Workbench, use a slightly deeper `#A8452F` (5.1:1 with Limestone); the original Oxide is kept for marks and artwork, where it isn't carrying text.

## Layout

A twelve-column grid, at most 1320px wide, with hairline rules between sections and square corners throughout. Spacing follows one scale: 4, 8, 12, 16, 24, 32, 48, 64, 96 and 128px.

## Terrain

The contour artwork on the homepage is drawn from real elevation data for the three places I've lived: the Texas Hill Country near Austin, Santa Barbara, and the coast of Maine. The data comes from the USGS 3D Elevation Program, which is in the public domain. A reproducible pipeline in the `terrain/` folder of the source repository downloads it, reprojects it to a local coordinate system, contours it and simplifies it for the web. Each study keeps a manifest recording its dataset, bounds, projection, vertical datum, resolution and every processing step.

[Draft: update this section when the production terrain studies are live. Until then the homepage shows a development placeholder drawn from synthetic data.]

## Technology

- Built with [Astro](https://astro.build) and TypeScript, and written in Markdown. Pages are generated ahead of time as plain HTML.
- Styles are hand-written CSS with custom properties; there is no CSS or UI framework.
- Hosted on GitHub Pages and deployed by GitHub Actions on every push to the main branch.
- No analytics, no cookies, no third-party scripts.
- Notes are available as an [RSS feed](/rss.xml).

The source is on [GitHub](https://github.com/aljones1816/aljones1816.github.io).

## Accessibility

The site aims for WCAG 2.2 AA: semantic HTML, a logical heading order, visible keyboard focus, text contrast of at least 4.5:1, and respect for reduced-motion preferences. Everything works without JavaScript. The terrain artwork has a text description of the place it shows, and a static version for anyone who prefers no motion.
