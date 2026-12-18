# Living Terrain — data pipeline

Turns USGS 3DEP elevation data into the contour studies drawn by the homepage's Living Terrain
artwork. Output formats are defined in [`docs/TERRAIN_CONTRACT.md`](../../docs/TERRAIN_CONTRACT.md);
intent in `docs/SPEC.md` §6–7.

The pipeline produces **data only**: truthful geometry and grids with full provenance. How the
data is drawn (frame, line hierarchy, tone, texture) is the render layer's job, in
`src/components/terrain/render/` (see the contract's "Data and rendering are separate layers"),
which also writes each study's `static.svg` when the site builds.

```
studies.yaml ──► build.py ──► public/terrain/<id>/{contours.json, elevation.bin}
                          └─► src/data/terrain/<id>.json, src/data/terrain/index.json
render layer (astro dev / build) ──► public/terrain/<id>/static.svg
verify.py ──► checks the files on disk against the source rasters ──► verification.json
candidates.yaml ──► build.py --candidates ──► contact_sheet.py ──► terrain/candidates/contact-sheet.html
```

## Setup

```sh
python3 -m venv ~/.venvs/terrain
~/.venvs/terrain/bin/pip install -r terrain/pipeline/requirements.txt
```

The rasteriser for the contact sheet uses Node with the `playwright` package (and its bundled
Chromium) — only needed for `contact_sheet.py`.

## Run

```sh
cd terrain/pipeline
python build.py              # every production study + index.json
python build.py --verify     # ...then verify.py
python build.py --only casco-bay-01
python verify.py             # verify what is on disk
python build.py --candidates && python contact_sheet.py   # curation contact sheet
```

A full build of all six studies takes well under a minute.

### Data access

Elevation is read straight from the USGS Cloud Optimized GeoTIFF tiles over HTTP range requests
(GDAL `/vsicurl/`), so only the blocks covering a study are fetched (a few MB per study, not the
~400 MB tiles):

```
https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/current/<tile>/USGS_13_<tile>.tif
```

Tiles are 1°×1° and named by their NW corner (`n35w120` = 34–35°N, 119–120°W); `tpipe/dem.py`
works out which tiles a study needs and mosaics them (the Casco Bay study spans two).

- Behind a TLS-intercepting proxy, point GDAL at the CA bundle: `CURL_CA_BUNDLE=/path/ca.crt`.
- `TERRAIN_DEM_DIR=/dir` — read `USGS_13_<tile>.tif` from a local directory instead (falls back to
  the network for tiles not present). Keep downloads outside the repo.
- `TERRAIN_CACHE_DIR` — warped study grids are cached as `.npz` (default `~/.cache/living-terrain`).
  Delete the cache to force a fresh read.
- `dataset: "1"` in a study selects the 1 arc-second (~30 m) product as a fallback.

## What the pipeline does

1. **Grid.** From the study's centre, cell size, viewport, rotation and drift it sizes a north-up
   grid in the NAD83 / UTM zone of the centre (EPSG:269xx) so the rotated viewport stays inside
   the grid across the whole drift (`tpipe/compose.layout`).
2. **Read & warp.** GDAL warps the source (EPSG:4269, NAVD88) onto that grid. Resampling is
   `average` when the cell is ≥1.5× the source resolution (all current studies), else bilinear.
3. **Water.** Nodata or elevation ≤ 0 m is water (sea). 3DEP lidar DEMs are *hydro-flattened*:
   lakes, wide rivers and sometimes the near-shore sea are set to one constant elevation (the water
   surface at survey time; Lake Travis reads 208 m ≈ its 681 ft full pool, Lake Austin 150 m). Those
   surfaces are detected as large, perfectly flat regions (3×3 range < 2 cm, area ≥
   `lake_min_area_m2`), followed along narrow reaches at ±0.15 m of their level, and treated as water
   at that level. Nothing is drawn on water and no bathymetry is invented. Water/land specks of a few
   cells are cleaned up.
4. **Smoothing.** Land-only (normalised) gaussian of `sigma` cells, so the sea never drags the
   coast down. Water cells are then filled just above the highest contour level at or below their
   surface, so contours above the water wrap the shore once instead of stacking on it.
5. **Contours.** Marching squares (scikit-image) at `interval` (every level is published; which
   ones dominate is an art-direction choice); Douglas-Peucker simplification (`simplify`, grid
   units) and removal of rings smaller than `min_ring_area` cells². Each level is split into runs
   by the slope of the smoothed surface at its vertices (classes <4°, 4–9°, 9–18°, ≥18°;
   `tpipe/derive.py`), so the render layer can weight lines by the ground under them. Optional
   `bands` are closed rings combined with the even-odd rule (none in the current studies). Water
   polygons and the shoreline come from the 0.5 isoline of a lightly blurred water mask.
6. **No shading.** Light and shadow are not published (since v3): the render layer lights
   `elevation.bin` in the browser for the real sun or moon over the place at the moment of
   viewing, and from directly overhead for the build-time first paint.
7. **Assets.** `contours.json` (whole grid, version 3), `elevation.bin` (unsmoothed resampled
   elevation, Int16 decimetres, water = −32768), and the manifest with full provenance (tile URLs,
   `tilePublishedAt` (the tiles' HTTP Last-Modified, i.e. USGS publication, not lidar acquisition:
   the 1/3″ product mosaics projects from several years), the pinned retrieval date, CRS, datum, every transformation, detected water bodies) and the
   region's IANA `timeZone` (for the local time beside the sky the plate is lit by).
8. **Checks at build time.** The grid→lon/lat affine is fitted by least squares over a 25×25
   lattice and must be < 0.001° max error (typically 2×10⁻⁵–4×10⁻⁴°). The viewport must stay inside
   the grid across the drift, and the marker must be visible at both ends of the drift.
9. **`verify.py`** re-reads the files from disk: exact vs affine lon/lat at random points; marker
   and random land points converted with the manifest `geo`, sampled from the original tiles and
   compared to bilinear `elevation.bin`; marker elevation within the study's `expect` range.

## Adding or changing a study

1. Find a window: `python explore.py --bounds W S E N --cell 50 --out /tmp/area.png` renders a
   hypsometric hillshade with a labelled graticule.
2. Add an entry to `candidates.yaml`, build candidates and look at the contact sheet. Iterate on
   centre, cell, interval, sigma and rotation.
3. Copy the winner into `studies.yaml` with display text and an `expect` range for the marker,
   run `python build.py --verify`, add a treatment (frame etc.) in
   `src/components/terrain/render/treatments.ts`, run `npm run build` and look at
   `public/terrain/<id>/static.svg`.

Order in `studies.yaml` is the order in `index.json` (Study 01, 02, … and the daily rotation).

### Study fields

| Field | Meaning |
|---|---|
| `id` | kebab-case, stable; asset folder name |
| `region` | `texas-hill-country` \| `santa-barbara` \| `coastal-maine` |
| `title`, `caption`, `description` | display text (place names only, no addresses) |
| `center` | `[lon, lat]` of the default viewport centre |
| `cell` | processing cell size, metres (viewport width in km = `viewport[0] × cell / 1000`) |
| `viewport` | `[w, h]` grid units of the default composition (default 320×284) |
| `rotation` | degrees clockwise the terrain is turned on screen, about the viewport centre |
| `drift` | `[dx, dy]` grid units of ambient translation per cycle (grid axes) |
| `cycle_seconds` | one full ambient cycle, out and back (SPEC §6.5: 60–180 s; default 180) |
| `retrieved_at` | date the source tiles were read (set in `defaults`); pinned so rebuilds are byte-identical |
| `interval`, `index_every` | contour interval (m), index every n-th level |
| `sigma` | smoothing, cells |
| `simplify`, `min_ring_area` | simplification tolerance (grid units), minimum ring area (cells²) |
| `bands` | `[]` (default), `auto`, or up to 4 `[from, to]` in metres (`to: null` = to the top) |
| `marker` | `{lonlat, snap: max, radius_m, label}`; omitted = highest land in the viewport |
| `biome` | curated artistic biome key (e.g. `mediterranean`, `rocky_coast`); written to `composition.biome`; picks the palette, see `docs/TERRAIN_CONTRACT.md` |
| `palette` | optional explicit palette id override (`composition.palette`); an unknown id fails the site build |
| `expect` | `[min, max]` plausible marker elevation, checked by `verify.py` |
| `flat_lakes`, `lake_min_area_m2` | hydro-flattened water detection |
| `style` | candidate-sheet render only (production art direction lives in the render layer) |
| `dataset` | `"13"` (1/3″, default) or `"1"` (1″) |

## Art direction

Not here. The pipeline's job ends at truthful data; `src/components/terrain/render/treatments.ts`
holds the presets and each study's treatment (frame, lighting exaggeration, the few inked
contours and their slope-weighted ink, Explore hairlines, water); `render/sun.ts`,
`render/shade.ts` and `render/plate.ts` light the elevation grid for the real sky, and
`render/svg.ts` draws it all, for both the build-time `static.svg` and the live plate. `tpipe/compose.render_static_svg` remains only for the curation contact sheet
(`--candidates`), as a plain contour render.

## Files

- `build.py` — CLI; one study → assets + manifest
- `verify.py` — source-raster verification → `verification.json`
- `explore.py` — reconnaissance hillshade of a lon/lat box
- `contact_sheet.py`, `rasterize.cjs` — curation sheet and PNG rendering
- `tpipe/dem.py` — tiles, range reads, warping, grids
- `tpipe/surface.py` — water classification, smoothing
- `tpipe/geometry.py` — marching squares, simplification, path serialisation
- `tpipe/derive.py` — slope classes (published derivative)
- `tpipe/compose.py` — layout, geo affine fit, candidate-sheet SVG
- `studies.yaml`, `candidates.yaml` — configuration
