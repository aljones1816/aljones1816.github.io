# Living Terrain — data contract

The contract between the **terrain data pipeline** (`terrain/pipeline/`, Python) and the
**Living Terrain component** (`src/components/terrain/`, Astro + TS). Either side can change
internally as long as this contract holds. Changes to the contract are made here first.

See `docs/SPEC.md` §6–7 for intent.

## Ownership

| Path | Owner |
|---|---|
| `terrain/pipeline/**` (scripts, `requirements.txt`, `README.md`) | pipeline |
| `terrain/candidates/**` (contact sheet, candidate renders; not deployed) | pipeline |
| `public/terrain/<study-id>/contours.json`, `elevation.bin` (data) | pipeline |
| `public/terrain/<study-id>/static.svg` (artwork, written by `src/integrations/terrain-render.mjs`) | render layer |
| `src/data/terrain/<study-id>.json` (one manifest per production study) | pipeline |
| `src/data/terrain/index.json` (ordered list of production study ids) | pipeline |
| `src/components/terrain/render/**` (treatments + renderer: the art direction) | render layer |
| `src/components/terrain/**` (everything else) | terrain component |
| everything else in the site | site |

## Data and rendering are separate layers (v3, 2026-12-15)

The **pipeline** publishes only truthful data: contours at a fine interval, split into runs by
the measured slope of the ground under them; water; the unsmoothed elevation grid; and the
manifest with full provenance (and, since v3, the place's IANA `timeZone`). It makes no styling
decisions, writes no `static.svg` and, since v3, publishes no shading: light is the render
layer's, computed from `elevation.bin` for the real sky at the moment of viewing.

The **render layer** (`src/components/terrain/render/`) owns the art direction:

- `treatments.ts` — the presets (the default is `terraced`, below; v4: `sage`, `relief` and `graphic` are continuous
  plates printed by `palette.ts`; `aquatint` is the v3 traced plate, with its tone steps, night
  plate and inked contours), and one declarative treatment per study: the **frame** (a window into the
  study's real grid, by centre and width; height from the 320:284 aspect), drift, lighting
  (vertical exaggeration and smoothing only: the light's *direction* is never chosen), the few
  contour levels inked as accents, hairlines for Explore, water and shoreline.
- `sun.ts` — sun position (NOAA solar-position algorithm, with refraction) and moon position
  and phase (principal terms of Meeus ch. 47/48), for the frame centre's lat/lon at an instant;
  the civil-twilight crossfade (0° → −6°) and the caption line. Unit tests in `sun.test.ts`
  (`npm test`) check them against USNO/NASA reference instants.
- `shade.ts` — illumination of the smoothed elevation grid from a sky position (Lambert, with
  cast shadows by a one-pass horizon sweep toward the light), posterised at a few thresholds
  relative to the light a flat field receives, traced into closed rings by marching squares,
  simplified. It reads `elevation.bin`; it never changes an elevation value.
- `palette.ts` (v4) — the continuous plate, in two separate layers. *Lighting*: per cell, direct
  light (Lambert with continuous cast-shadow visibility, from `shade.ts`), sky light (openness,
  brighter toward the sun) and, at dusk, the glow of the horizon from the sun's azimuth, combined
  by weights that depend only on the sun's altitude and the moon's altitude and phase into a
  tone position t ∈ [0, 1]; an exposure window per regime (a moonless night reaches only the
  bottom of the ramp, a full high moon most of it). *Palette*: t is looked up (Catmull-Rom, no
  posterising except in `graphic`) in token ramps blended in OKLab by the same sky weights
  (`BLEND`, in `ramp.ts`): daylight above 20° sun, then toward the 6° golden ramp (20° → 6°) and
  the 0° horizon ramp (6° → 0°), then dusk (0° → −4°) and moonlight (−4° → −10°). Ramps of
  different lengths are sampled by tone position. Golden warmth applies per pixel only as far as
  the pixel receives direct sun, so shadows keep the daylight ramp's forest greens. Under a low
  sun the flat-ground reference is held at 14° and the highlight span widens, so lit slopes keep
  internal modelling instead of clipping to cream. Lighting is evaluated on a 2× Catmull-Rom
  refinement of the smoothed grid (`lattice`, `shade.ts refine`): normals then span one cell
  instead of two, which sharpens ridges and gullies without changing any elevation sample.
  `platePixels` also returns the tone per cell, which the renderer uses for contour ink. Also the
  contour inks for the sky (dark muted shadow anchor by day, a pale sage from the same sky over
  deep shade, pale silver-sage by moonlight, dimmer with less moon). Unit tests in
  `palette.test.ts`.
- `plate.ts` — (`aquatint`) from the sky and the treatment, the tone plates to trace and how to print them:
  sun steps (fading over the last 3° before sunset; lighter steps graded harder under a high
  sun so noon does not print blank, never the true-shadow step), moon steps at night (scaled by
  phase and altitude, softer and lower in contrast), or, with no sky (the build), light from
  directly overhead.
- `svg.ts` — the renderer: contours + traced tone rings or the continuous plate's image (an
  `<image>` placed in grid units under the vector water and contours) + treatment → SVG markup.
  Continuous plates ink contours at rest in two levels: primary (the study's chosen levels, about
  1.1 px) and one intermediate (the real level nearest the midpoint between adjacent primaries,
  about 0.6 px at a third of the primary opacity), dropped on runs whose slope class would put
  lines closer than 5 px on a 349 px plate. Where a line crosses deep shade (tone below
  `Inks.darkBelow`, smoothed along the line with hysteresis) it is inked in the pale ink. Every
  other level is an Explore-only hairline. Pure, so the
  same code writes `static.svg` at build time (clipped to the frame) and draws the live plate in
  the browser (whole grid, plus hairlines and the survey grid, shown only in Explore). It only
  selects, clips and groups geometry; it never moves a vertex. The palette crossfades from the
  day plate to the inverted night plate through civil twilight.
- `study.ts` — composition checks: the frame must stay on the grid across the whole drift
  (the build fails otherwise).
- `static.ts` + `src/integrations/terrain-render.mjs` — rewrite each `static.svg` when `astro dev`
  or `astro build` starts, so the committed artwork always matches the treatment.

In the browser, `client/live.ts` computes the sky for the frame centre, has
`client/sun-worker.ts` (a same-origin module worker; CSP `script-src 'self'` covers it) light
`elevation.bin`, and fades the lit plate up from the paper (with JS, the static plate is held back
until then, or for at most 3 s; a new study waits up to 2.5 s for its lit plate before showing it); it recomputes every two
minutes while visible (no animated transition under reduced motion). `?sun=<ISO instant>` fixes
the instant (sun and moon) for tests and screenshots; `?preset=sage|relief|graphic|aquatint|terraced`
switches the preset (terraced: see below). For the continuous presets the worker paints the plate at twice the grid's
resolution and encodes it (OffscreenCanvas → WebP data URL, JPEG where WebP cannot be encoded;
the page encodes it if the worker cannot); CSP `img-src 'self' data:` covers it. The worker also
fetches `contours.json` and runs `render/svg.ts` itself, returning the finished plate markup, so
the main thread only parses and inserts it (the same markup the page would build; the page
builds it only when the worker is unavailable). The worker formats the caption's local time too
(the first time-zone format costs ~45 ms on a throttled phone). It keeps derived surfaces for
the two most recent studies.

**The day in paper** (`client/slider.ts`, lazy, loaded once the live plate is up; not
under Save-Data or the `aquatint` preset). One picture under the readout, across the caption, for
the 24 hours around the solar noon nearest now (`sun.ts dayWindow`: the solar noon within ±12 h),
drawn as cut paper like the plate. It shows the sky and sets the hour.
Left to right is time. Night is the page itself, with no fill or frame; daylight is a
stack of sheets, each a step lighter than the page (the picture stays in the page's own tones,
SPEC §22): each sheet rises from the horizon
where the sun passes its height (−18°, −12°, −6°, 0°, +6°) and reaches the top of the picture 22°
of sun later, so the ridgelines meet the ground at the real astronomical, nautical and civil
dawns and dusks, sunrise and sunset; a winter day is a low hill of light, a summer day a broad
one.
The sun and the moon stand at the hour shown, at height = (1 + k)·s / (|s| + k) above the horizon,
where s = sin(altitude) and k = `LIFT` = 0.25: straight overhead touches the top as before, and
the climb is quick near the horizon, so that a low winter sun (23° at noon in Maine, three
quarters of the way up) has an arc worth dragging rather than resting on the land (Dec 2026).
The moon (`moonPosition`, as for the plate's light) with its
phase; below the horizon they are behind the land. The land is three sheets in the study's own
ramp (`CUT[id].ramp`), the far one level with the horizon. The picture is redrawn at its width in
CSS pixels (ResizeObserver). It is `aria-hidden`; the sky sentence says the same in words.
A thread with a pin above the picture marks the hour shown. A press or a drag anywhere on the
picture sets the time under the pointer (the pointer is captured; up and down still scrolls the
page, `touch-action: pan-y`), with a notch above the picture marking now. It is an
ARIA slider (`role="slider"`, value in minutes since the span's start, value text in words): drag, or arrows
±10 min, Page Up/Down ±60 min, Home/End. Letting go (pointer up or cancel, blur, Escape) springs
the time back to now like a rubber band (a damped spring, 720 ms whatever the distance, so the
farther it was pulled the faster it travels; it runs a few percent past now and settles) while the
keyframes dissolve into the live plate over the second half; under reduced motion it jumps, with
no fades. Switching study or entering Explore also returns to now.
Lighting takes too long to follow a pointer, so the day is pre-rendered: while the page is visible,
the figure on screen and the browser idle, the worker draws the plate every 15 min by day and
every 30 at night (sun below −6°) with the resting plate's treatment, ramp and inks, but lean (no
survey grid or hairlines; the slider is off in Explore) and at two pixels per cell instead of three:
one request per keyframe (~50 ms each on a desktop Mac, ~70 frames for the 24 hours),
nearest now first. Each keyframe's image is decoded into an `<img>` before it counts as ready,
and that `<img>` draws the keyframe's image (placed in grid units exactly where the SVG would
place it, under the keyframe's vector layer): an SVG `<image>` decodes on first paint, so the
first pass over each keyframe stalled and flashed. The slider enables as soon as two keyframes bracket now and widens as the rest
arrive (the thread goes only as far as the hours drawn so far). Keyframe markup is kept as strings (~100 KB each, ~7 MB for
the 24 hours); at most six are parsed into SVG at once. While in use, the two keyframes either side of
the slider's time are stacked over the live plate (`.terrain__scrub`, each on its own compositor
layer), the upper at the fraction between them: an exact linear dissolve, contours included. The
ambient drift and the two-minute light clock are held (`lightState.scrub`); letting go hands the
caption back and runs the clock once. Switching study drops the keyframes and starts again for the
new one; a day that has rolled over is redrawn the next time the slider is used.

Delivery: `elevation.bin` is octet-stream, which Cloudflare's static assets do not compress, so
the build writes `dist/terrain/<id>/elevation.bin.gz` (never committed). `client/elevation.ts`
reads it through `DecompressionStream` (any failure, or a wrong length, falls back to the raw
file); live light, Explore and Relief share one fetch per study. `public/_headers` caches
`/_assets/*` (content-hashed) for five minutes (the rule also applies to 404s), and `/terrain/*` (requested with a `?v=` content version by `studies.ts`, so a rewritten file is
never served stale) for an hour, then
stale-while-revalidate for a day (ETag). The relief model (`client/relief-gl.ts`, `relief-canvas.ts`) takes its colours, tone
steps and light direction (the real sun when it is above 5°) from the same treatment.

The manifest's `composition.viewport` and `drift` remain the pipeline's *data window* (what the
grid was sized around). The component shows the treatment's frame instead; Explore can zoom out
from the frame to the whole grid. `composition.marker` is unchanged and still drives the readout.

## Coordinate space

Each study has a **processing grid**: a north-up raster in a local projected CRS (UTM zone for
the region, WGS84 / NAD83 as appropriate), `cols × rows` cells of `cellSizeMeters`.

All browser geometry is expressed in **grid units**: x = column (0 at west edge, increasing
east), y = row (0 at north edge, increasing south). One grid unit = one cell.

The grid covers an area somewhat larger than the default composition so the ambient animation
can drift through real terrain without running off the data.

## Manifest — `src/data/terrain/<id>.json`

```jsonc
{
  "id": "santa-ynez-01",              // kebab-case, stable; also the asset folder name
  "regionId": "santa-barbara",          // "texas-hill-country" | "santa-barbara" | "coastal-maine"
  "regionName": "Santa Barbara",        // display, region level
  "timeZone": "America/Los_Angeles",    // IANA zone of the place (v3): local time in the sky caption
  "title": "Santa Ynez Mountains",      // display, study level (place name, no addresses)
  "caption": "Santa Ynez Mountains, California", // figure caption line
  "description": "…",                   // 1–2 sentence accessible description: what landform, that it is real elevation data

  "bounds": { "west": -119.8, "south": 34.4, "east": -119.6, "north": 34.55 }, // WGS84 degrees of the full grid
  "projection": "EPSG:32611",
  "verticalDatum": "NAVD88",
  "elevationUnits": "meters",
  "source": {
    "name": "USGS 3D Elevation Program (3DEP) 1/3 arc-second DEM",
    "url": "https://prd-tnm.s3.amazonaws.com/…/USGS_13_n35w120.tif",
    "tiles": ["USGS_13_n35w120"],
    "retrievedAt": "2026-12-14",          // date the tiles were read; pinned in studies.yaml
    "tilePublishedAt": "…",               // latest HTTP Last-Modified of the tiles: when USGS last published
                                          // them, NOT a lidar acquisition date (the 1/3″ product mosaics
                                          // source projects from several years)
    "originalResolutionMeters": 10,
    "license": "Public domain (USGS)"
  },
  "processing": {
    "cellSizeMeters": 20,
    "smoothing": "gaussian sigma=1.0 cells",
    "simplification": "Visvalingam, tolerance …",
    "transformations": ["reprojected to EPSG:32611", "resampled bilinear to 20 m", "…"]
  },

  "grid": {
    "cols": 400, "rows": 360,
    "cellSizeMeters": 20,
    "originX": 245000.0, "originY": 3825000.0   // projected coords of the top-left corner of cell (0,0)
  },
  // Linear approximation of grid → geographic coordinates, valid within this study
  // (max error must be < 0.001°; pipeline verifies this and records it).
  // lon = a + b*x + c*y ; lat = d + e*x + f*y   (x, y in grid units)
  "geo": { "a": -119.8, "b": 0.0002, "c": 0.0, "d": 34.55, "e": 0.0, "f": -0.00018, "maxErrorDeg": 0.00003 },

  "elevation": {
    "min": 2.1, "max": 1198.4,            // over the grid, meters, land only
    "contourInterval": 40,
    "indexContourInterval": 200,
    "levelCount": 30,
    "maxExaggeration": 4                  // sensible VE limit for relief mode (1, 2, 4 or 8)
  },
  "water": {
    "present": true,                       // ocean / lake / river surface present in the window
    "rule": "elevation <= 0 m or nodata treated as water; no bathymetry"
  },

  "composition": {
    "viewport": { "x": 40, "y": 30, "w": 300, "h": 260 },  // default visible window, grid units
    "defaultRotation": 0,                  // degrees clockwise, applied about viewport centre
    "drift": { "dx": 40, "dy": -12 },      // total ambient translation over one cycle, grid units; must stay inside the grid
    "cycleSeconds": 180,                   // one full ambient cycle, out and back (SPEC §6.5: 60–180 s)
    "marker": { "x": 210, "y": 140 },      // resting survey marker position, grid units (a meaningful point: a summit, a confluence)
    "biome": "mediterranean",              // curated artistic biome key (see Palettes below); null/absent → fallback palette
    "palette": null                        // optional explicit palette id; wins over biome, unknown id fails the build
  },

  "assets": {
    "staticArtwork": "/terrain/santa-ynez-01/static.svg",
    "contours": "/terrain/santa-ynez-01/contours.json",
    "elevationGrid": "/terrain/santa-ynez-01/elevation.bin"
  }
}
```

## Palettes and biomes (terraced relief)

`src/components/terrain/render/terraced/palettes.json` is the versioned catalog (six pigments,
lowest to highest elevation, plus a shadow ink per palette; `palettes.ts` validates it on import).
Each manifest carries a human-curated `composition.biome` (chosen once, never inferred from the
terrain or a remote service) and an optional `composition.palette` override. Both are copied from
the study's entry in `terrain/pipeline/studies.yaml` by `build.py`.

Resolver (`resolvePalette`): an explicit known `palette` id wins; an unknown explicit id throws
(`studies.ts` runs it for every study, so it fails the build); otherwise the biome is normalised
(trim, lowercase, runs of whitespace/hyphens to `_`) and matched against the palettes' `biomes`;
an unknown or missing biome falls back to California Modernist. Biome keys are unique across
palettes. The biome taxonomy is an artistic grouping, not a scientific biome classification.

California Modernist was the approved mock's palette; the palettes in use (Modernist, Maritime,
Limestone, Spruce & Moss) and the night grade (pigments mixed 55 % x night toward the shadow ink in
OKLab) were approved by the owner in December 2026. The remaining palettes are unused proposals. `StudyData` exposes `biome` and `paletteId` to the client.

Current assignments: santa-ynez-crest-01 `mediterranean`, point-arguello-01 `coastal_scrub`
(Modernist); casco-bay-01 `temperate_coastal` and mount-desert-island-01
`rocky_coast`, both with the explicit override `palette: "spruce"` (Spruce & Moss);
lake-travis-01, colorado-river-01 `limestone_hills` (Limestone & Sienna). All approved by the
owner in December 2026, along with the provisional night grade, except casco-bay-01's override,
which came with the blue page (SPEC §22): in Maritime Cyanotype its hills read as water.

## Terraced preset (the default since Dec 2026)

The approved stacked-plate relief (`terrain/reference/terraced/IMPLEMENTATION.md`), approved by
the owner and the default preset since December 2026 (`?preset=sage` etc. still switch). Stages in
`render/terraced/` (quantize, shadow, light, raster, palettes; `plate.ts` chains them, pure).

- **Spec per study** (`render/terraced/studies.ts`): a fixed domain `lo`/`hi`/`gamma`, five
  thresholds, land-only smoothing `sigma` (3–5 cells) and `step = STEP_OF_FRAME × 284 × stepK`
  grid units per tier (`stepK`, default 1, is the optional per-landscape vertical scale: 0.6 for
  Mount Desert Island, 0.65 for Casco Bay, whose compact relief otherwise stands in columns); the metres at which each tier begins are written beside each study. Optional
  `back` (composition only): the ground row shown at the frame centre moves that many units north
  (`terracedYc`). Palette from the manifest's biome / palette (`resolvePalette`).
- **Worker** (`client/sun-worker.ts`, `terraced` job): the study's field and tier grid are built
  once per spec; per sky `skyLight` → `castShadow` → `gradeFor` → `renderTerraces` over the
  ground the plate can show (`studies.ts obliqueView`: the frame swept over its drift, 8 units
  of margin, mapped back through the camera, the bottom reaching forward by the highest shelf's
  lift). The resting plate's scale matches the device (`live.ts deviceScale`: stage width ×
  devicePixelRatio / frame width, rounded up to 0.5 px per grid unit, at least 2, held to 4.5 MP:
  ≈ 4.5 on a 390 px phone at DPR 3, 6 on a 1440 px desktop at DPR 2, 3 at DPR 1); slider
  keyframes stay at 2 and hand back to the crisp plate on release. WebP-encoded, returned as finished
  markup: `renderSvg` with `raster` placed at the image's own placement (the oblique image is
  taller than the grid and shifted up; the live SVG has `overflow: visible`), class `lt-oblique`,
  and no vector water or shoreline (the raster draws water as paper). Where the image reaches the
  grid's back or front edge (a cut, not a landform) it fades to paper over the camera's lift plus
  24 grid units (`plate.ts fadeEdges`). Drift, the light clock, the caption, `?sun=`, the study
  pictures, pause and the sun slider are unchanged.
- **Explore**: entering Explore draws the plan view alone (`live.ts ensurePlan`, a `planOnly`
  job; tilt 0, same light and grade, over the whole grid at the device scale, held to 4.5 MP so
  1:1 at Explore's resting zoom on a 1440 px DPR 2 screen) and slips it in beside the oblique
  image as `lt-plan`; later plates of the light clock carry both. It shows only under
  `.terrain--exploring` while the oblique image hides; grid, hairlines and contours print over
  it as before. Relief mode is unchanged.
- **First paint**: `static.svg` is the default preset's. Under `?preset=terraced` the pre-paint
  script marks the figure `data-terrain-hold` and holds the placeholder back up to 10 s (not 3),
  and a new study waits as long, so the sage plate does not flash before the terraced one.
  `render/static.ts` can write a terraced `static.svg` (no sky: no cast shadow, walls at their
  permanent contrast; whole grid depth over the frame's columns) when `DEFAULT_PRESET` is
  `"terraced"`: flipping the default is one line in `render/treatments.ts`.
- **Cast shadows** follow the real sun or moon's azimuth and altitude, but their reach is held to
  the approved reference's (`shadow.ts MAX_REACH_STEPS` = 4.5 steps): with the exaggerated
  relief, uncapped winter shadows would cover most of the plate. Their soft edge is a fixed
  width on the ground (`PENUMBRA` = 0.75 grid units at the ends, any altitude; the sides
  antialiased by a 1-sample tent blur within each shelf, `SIDE_BLUR`), not a clearance ramp, which
  smeared winter-morning ends over 30+ units. Rays are walked as a supercover, so a thin shelf
  cannot leave a lit streak in its shadow. The lip of a cut stays at its fixed blend toward the
  ink (as in the reference), so it reads lighter than a shelf top in full shadow.
- **Night** (owner-approved Dec 2026): the real moon casts the shadows (`skyLight`), and the
  pigments are darkened toward the ink by `gradeFor` (55 % × night, OKLab). Water stays paper.
- Cost (Chromium, worker, Santa Ynez): resting plate ≈ 0.65 s at 390 px DPR 3 (scale 4.5,
  ≈ 2.5 MP) and ≈ 0.9–1.1 s at 1440 px DPR 2 (scale 6, ≈ 4.5 MP), of which geometry ≈ 0.07 s
  (first light of a study only), shadow ≈ 0.04 s, oblique 0.3–0.5 s, WebP encode 0.2–0.45 s;
  0.45 s at DPR 1. Slider keyframes ≈ 140 ms each (44 in ≈ 6 s). Plan view on entering Explore
  0.5 s (phone) to 1.0 s (desktop). Nothing on the main thread but parsing the markup.

## `contours.json` (version 3)

```jsonc
{
  "version": 3,
  "cols": 400, "rows": 360,
  "interval": 40, "indexInterval": 200,       // indexInterval: the cartographic index, informative
  "slopeBreaks": [4, 9, 18],                   // degrees: slope classes 0 <4°, 1 4–9°, 2 9–18°, 3 ≥18°
  "levels": [
    // Every level at `interval`. `runs[k]` is the level's contour lines where the smoothed
    // surface's slope is in class k (SVG path data, grid units, 1 decimal; "" if none). The
    // runs of a level together are the complete contour; neighbouring runs share an end vertex.
    { "elev": 40, "index": false, "runs": ["M12.3 4.1L13 5.2…", "M…", "", ""] }
  ],
  "bands": [                                   // optional (none in current studies); from/to metres
    { "from": 600, "to": 800, "d": "…" }
  ],
  "water": { "d": "…" },                       // optional: polygon(s) of water, grid units
  "shoreline": { "d": "…" }                    // optional: shoreline stroke
}
```

Version 2 added a `shade` object (hillshade rings for a fixed 315°/45° light); v3 drops it, as the
render layer now lights `elevation.bin` itself for the real sky. Version 1 files had `levels[].d`
(the whole level) instead of `runs`; the renderer still accepts it as a single class. Closed
rings end in `Z`; open lines (clipped at the grid edge, or a run split by slope class) do not.
Target size: ideally ≤ 150 KB gzipped per study (v3: 25–53 KB).

## `elevation.bin`

Row-major `Int16` little-endian, `cols × rows` values matching `grid`. Value = elevation in
**decimeters** (meters × 10, rounded). `-32768` = nodata / water. Used for the survey-point
readout (bilinear interpolation), relief mode and, since v3, the plate's light and shadow
(loaded after first paint, when idle; skipped under Save-Data). 230–245 KB raw, 67–201 KB gzip.

## `static.svg` (render layer)

Self-contained SVG with no script and no external references, written by the render layer from
`contours.json`, `elevation.bin` and the study's treatment. `viewBox` equals the treatment's
frame. The build cannot know when the page will be seen, so the plate is lit from directly
overhead: tone follows steepness alone, no shadows, nothing pretending to be an hour of the day.
It is the deliberate first paint (and the no-JS artwork, and the image Survey Studio embeds);
the browser crossfades the real sun or moon in over it. v4 (continuous preset): the overhead
light printed through the daylight ramp as an embedded WebP data URL (2 px per cell, clipped to
the frame plus a small margin), under vector water and the primary and intermediate contours; v3
(`aquatint`): traced tone rings. Geometry is clipped to the frame (fills exactly, lines one
vertex past the edge). No grid, no marker, no text, no Explore hairlines, no grain overlay
(removed in v4). Sizes: 15–30 KB (6–15 KB gzip).

## `index.json`

```json
{ "studies": ["texas-…-01", "santa-ynez-01", "maine-…-01", "…"] }
```

Order defines the study numbers shown in the UI (Study 01, 02, …) and the daily rotation order.

## Daily selection (component side)

`index = hash(YYYY-MM-DD in America/New_York) mod studies.length`, computed both at build time and
in an inline pre-paint script so first paint is already the right study on a static site.

## Clarifications (pipeline v1, 2026-12-14)

Additive clarifications from the pipeline side; nothing above changes shape.

- **Cell centres.** Grid units put the top-left *corner* of cell (0,0) at (0,0), so the value of
  `elevation.bin[r * cols + c]` belongs to the cell centre (c + 0.5, r + 0.5). To read elevation at
  grid point (x, y), interpolate bilinearly at (x − 0.5, y − 0.5) in array indices.
  Projected coordinates: `X = originX + x * cellSizeMeters`, `Y = originY − y * cellSizeMeters`.
- **`projection`** is NAD83 / UTM (`EPSG:26911` Santa Barbara, `EPSG:26914` Texas, `EPSG:26919`
  Maine), matching the source datum. `geo` returns NAD83 lon/lat (within ~1 m of WGS84, far below
  display precision).
- **Rotation.** `defaultRotation` turns the *terrain* clockwise on screen by that many degrees
  about the viewport centre (SVG `rotate(+deg, cx, cy)` applied to grid-space content). The grid
  is sized so the rotated viewport stays inside it across the whole drift.
- **Drift** is in grid axes (unrotated): the viewport moves from `viewport` to
  `viewport + (dx, dy)` over a cycle. The marker lies inside the viewport at both ends.
- **`static.svg`** (v1; v2 is described above) has `viewBox="x y w h"` of the viewport, `preserveAspectRatio="xMidYMid slice"`,
  a paper rect large enough for any rotation, and its content in one `<g transform="rotate(…)">`
  in grid units. Strokes use `vector-effect: non-scaling-stroke`, so their widths are screen px at
  any display size. It contains only geometry near the viewport.
- **Path data** uses absolute `M`, `L`, `Z` only; after `L`, further coordinate pairs are implicit
  line-tos (`M1 2L3 4 5 6Z`). Coordinates ≥ 0, at most 1 decimal. Open contour lines end at the
  edge cells' centres (0.5 units inside the grid edge). Band and water rings are closed along the
  grid edge and must be filled with `fill-rule: evenodd`.
- **`bands[].to`** may be `null`, meaning "to the top of the terrain".
- **Water.** In addition to ≤ 0 m / nodata, hydro-flattened lake, river and near-shore sea surfaces
  (constant-elevation regions in the lidar DEM) are water. They are `-32768` in `elevation.bin` and
  inside `water.d`; contours never cross them. `processing.waterBodies` lists each with its level.
- **`elevation.min`** is the lowest *land* value and may be 0.
- **Extra manifest fields** (optional, informative): `source.urls`, `source.tilesPublishedAt`
  (per tile), `source.tilePublishedNote`,
  `source.sourceCrs`, `source.access`, `processing.waterBodies`, `processing.pipeline`,
  `composition.markerLabel` (place name or `null`) and `composition.markerElevation` (m).
- **Sizes (v1).** `contours.json` 22–45 KB gzipped, `static.svg` 71–127 KB, `elevation.bin`
  ~230–245 KB raw (35–200 KB gzipped; serve with compression, load lazily).

## Cut paper (all six studies)

A study with an entry in `render/cut/studies.ts` and a `layers.bin` is drawn as thin paper sheets
seen from straight above, instead of the terraced blocks, everywhere the terraced preset is used
(live plate, sun slider, Explore's plan, `static.svg`). A study without them falls back to the
terraced blocks.

- `python terrain/pipeline/layers.py <id>` writes `public/terrain/<id>/layers.bin` (heights and
  shoreline at a third of the grid's cell; format in the script and `render/cut/data.ts`) and adds
  `layers` and `assets.layers` to the manifest. Run it again after `build.py`.
- The worker reads `layers.bin(.gz)` itself; such a study downloads `elevation.bin` only for
  Explore and Relief.
- Shadows follow the real sun or moon, with the angle held to a range that reads as paper
  (`displayTan` in `render/cut/plate.ts`); low sun warms the sheets, night has its own blue ramp.
- The resting plate is trimmed to an outline (`outline()` and `SHAPES` in `layers.py`): land wholly
  inside the frame keeps its real shore, land the frame would cut is trimmed. Explore and Relief
  show all of it. Trimming never moves a height or a shoreline.
- Open water is transparent, not painted: encoded, the page colour comes back a level off and the
  plate would show as a faint box.
- These studies do not drift (`render/study.ts`), so the pause button is hidden.
- Two sets of shadows. Each sheet throws its own hairline shadow (`step`), its angle held to a
  range that reads as paper (`displayTan`) and capped at two sheets over open water (`SHORE`) so
  the trimmed rim never outweighs the hills. The mountains throw the long ones that move across
  the land through the day: `cast()` in `plate.ts` sweeps them at the plate's own resolution over
  the ground's unstepped height, with the relief raised (`relief` in `studies.ts`) so they show at
  this size. They follow the real sun further down than the sheets' do (`reachTan`: drawn for a
  sun from about 9° at the horizon to 46°), so evening shadows run long. Each carries how far it
  has run from the ridge that threw it: crisp at the foot, softer (`SPREAD`) and thinner
  (`REACH`, `THIN`) far out. Where a study's water is the open sea (`sea` in `studies.ts`) they
  fall across it; an inland study's water lets them pass without showing them, and they end at
  ground the outline has trimmed away. Slope shading (`relief()`) is kept faint (`SLOPE`) so the
  sheets still read as flat paper.
- Shadow is each sheet's own colour, darker and turned towards blue (`shaded()`, in OKLab; violet
  against the amber of a low sun, shallower by moonlight), so shaded paper is still that paper.
  A mountain's shadow stops short of full depth (`CAST`) and the sheets' own shadows make up the
  rest inside it, so the stack still reads there.
