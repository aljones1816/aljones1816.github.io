---
title: "Colophon"
description: "How alanjones.dev is made: typography, colour, technology, terrain data and accessibility."
updated: 2026-12-14
---

This site is a small, permanent place to keep work, writing and interests. It is built to last a long time with very little maintenance: static pages, a few typefaces, no tracking.

## Typography

Three typefaces, each with one job.

- **Newsreader**, by Production Type, is the editorial serif: headlines, article text and the occasional italic. It is served as a single variable font per style, covering every weight from one small file, and set a little tighter at headline sizes.
- **Bricolage Grotesque**, by Mathieu Triay, is the functional sans: navigation, project titles, short descriptions. Heavy weights are kept for project identities.
- **IBM Plex Mono**, by Mike Abbink and Bold Monday for IBM, is for annotation: dates, figure labels, section numbers and metadata.

All three are released under the SIL Open Font License and are self-hosted, so the site makes no requests to font services. Only the Latin subsets a page needs are downloaded.

## Colour

The palette is light, warm and slightly cool, taken from limestone, lichen, deep water and iron oxide.

| Swatch | Name | Hex | Use |
|---|---|---|---|
| <span class="swatch" style="background:#F1EFE6"></span> | Limestone | `#F1EFE6` | Page background |
| <span class="swatch" style="background:#263D41"></span> | Deep Ink | `#263D41` | Headings, dark panels |
| <span class="swatch" style="background:#84998B"></span> | Lichen | `#84998B` | Contours, secondary graphics |
| <span class="swatch" style="background:#B74D34"></span> | Oxide | `#B74D34` | Markers and editorial marks |
| <span class="swatch" style="background:#D2D9CB"></span> | Fog | `#D2D9CB` | Secondary surfaces |
| <span class="swatch" style="background:#E7E8DE"></span> | Terrain Paper | `#E7E8DE` | Code blocks and other inset surfaces |
| <span class="swatch" style="background:#46534F"></span> | Graphite Green | `#46534F` | Body text |
| <span class="swatch" style="background:#56685D"></span> | Muted Ink | `#56685D` | Annotations |
| <span class="swatch" style="background:#A8ADA4"></span> | Survey Rule | `#A8ADA4` | Fine rules |

Two tones were adjusted for contrast. Muted Ink was darkened from `#65786D` to `#56685D` so small annotations pass WCAG AA on the page background (5.2:1). Oxide text, and the oxide field behind the Workbench, use a slightly deeper `#A8452F` (5.1:1 with Limestone); the original Oxide is kept for marks and artwork, where it isn't carrying text.

## Layout

A twelve-column grid, at most 1320px wide, with hairline rules between sections and square corners throughout. Spacing follows one scale: 4, 8, 12, 16, 24, 32, 48, 64, 96 and 128px.

## Terrain

The contour artwork on the homepage is drawn from real elevation data for the three places I've lived: the Texas Hill Country near Austin, Santa Barbara, and the coast of Maine. There are six studies, two for each place. The homepage shows one each day, chosen from the date in Maine, so everyone sees the same figure on the same day; the arrows beside the caption page through the rest.

| Study | Source tiles | Drawn at | Contours |
|---|---|---|---|
| 01 Lake Travis, Texas Hill Country | `n31w098`, `n31w099` | 36 m | every 10 m |
| 02 Santa Ynez Mountains, California | `n35w120` | 36 m | every 40 m |
| 03 Mount Desert Island, Maine | `n45w069` | 80 m | every 20 m |
| 04 Colorado River, Balcones Canyonlands | `n31w098` | 28 m | every 10 m |
| 05 Gaviota Coast, California | `n35w120`, `n35w121` | 38 m | every 40 m |
| 06 Casco Bay, Harpswell, Maine | `n44w070`, `n44w071` | 28 m | every 2 m |

All six come from the USGS 3D Elevation Program's 1/3 arc-second (about 10 m) elevation model, which is in the public domain, with heights in metres above the NAVD88 datum. A reproducible pipeline in the `terrain/` folder of the source repository reads just the parts of each tile it needs, reprojects them to the local UTM zone (NAD83), averages them down to the grid size above, smooths the land gently and traces the contours. The drawing is kept separate from that data and treats it more like a print than a map: each figure is a close crop of its study, lit by the sun where it stands over that place at the moment you look, worked out in your browser from the elevation grid, with the shadows it casts printed as continuous tone, a few contours inked on top. The colours follow the sky: warmer on sunlit slopes as the sun gets low, cooler through dusk, and after dark a deep blue-green in which the moon, when it is up, lights the ground according to its phase and height. The light is recomputed every couple of minutes. The line under the figure gives the sun's or moon's direction and height and the local time there. Before your browser has done the sums, the plate is lit from straight overhead, which favours no hour of the day. Lakes, rivers and the sea are left as bare paper: there is no invented underwater terrain. Each study keeps a manifest recording its dataset, the date each tile was last published, bounds, projection, datum, resolution and every processing step, and a verification script checks the published files against the source data. The publication dates are not survey dates: the 1/3 arc-second model is a mosaic of lidar projects flown in different years.

Heights are averages over a grid cell, so summits read a little low. The spot height beside the survey marker in Explore, like the survey readout, comes from the averaged grid (cells 28 to 80 m across, depending on the study), which puts it up to about 5 m under the highest point in the 10 m source data: Cadillac Mountain shows 461 m, where the source reaches 466 m.

The figure is a static drawing first, so it shows even without JavaScript. After the page has loaded it drifts very slowly through the surrounding terrain, out and back over three minutes; the pause button stops it, and it stays still if your system asks for reduced motion. Explore turns the figure into a survey: the readout gives the latitude, longitude and height of the point under the crosshair, interpolated from the unsmoothed elevation grid, and it can be moved with the arrow keys as well as the pointer. Relief raises the same grid into a small block model, drawn with WebGL, with an adjustable vertical exaggeration. The Santa Barbara studies are steep enough to stop at 2×; the low Casco Bay islands, under 60 m high, go up to 16×.

## Technology

- Built with [Astro](https://astro.build) and TypeScript, and written in Markdown. Pages are generated ahead of time as plain HTML.
- Styles are hand-written CSS with custom properties; there is no CSS or UI framework.
- Hosted on GitHub Pages and deployed by GitHub Actions on every push to the main branch.
- No analytics, no cookies, no third-party scripts.
- Notes are available as an [RSS feed](/rss.xml).

The source is on [GitHub](https://github.com/aljones1816/aljones1816.github.io).

## Accessibility

The site aims for WCAG 2.2 AA: semantic HTML, a logical heading order, visible keyboard focus, text contrast of at least 4.5:1, and respect for reduced-motion preferences. Everything works without JavaScript. The terrain artwork has a text description of the place it shows and a static version for anyone who prefers no motion; its motion can be paused, and the survey readout is announced to screen readers as the point moves.
