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
| `public/terrain/<study-id>/**` (browser assets) | pipeline |
| `src/data/terrain/<study-id>.json` (one manifest per production study) | pipeline |
| `src/data/terrain/index.json` (ordered list of production study ids) | pipeline |
| `src/components/terrain/**` | terrain component |
| everything else in the site | site |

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
    "palette": null                        // optional named palette override
  },

  "assets": {
    "staticArtwork": "/terrain/santa-ynez-01/static.svg",
    "contours": "/terrain/santa-ynez-01/contours.json",
    "elevationGrid": "/terrain/santa-ynez-01/elevation.bin"
  }
}
```

## `contours.json`

```jsonc
{
  "cols": 400, "rows": 360,
  "interval": 40, "indexInterval": 200,
  "levels": [
    { "elev": 40, "index": false, "d": "M12.3 4.1L13 5.2…Z M…" }  // SVG path data, grid units, 1 decimal
  ],
  "bands": [                                   // optional subtle fills; from/to in meters, few (≤4)
    { "from": 600, "to": 800, "d": "…" }
  ],
  "water": { "d": "…" },                       // optional: polygon(s) of water, grid units
  "shoreline": { "d": "…" }                    // optional: restrained shoreline stroke
}
```

Paths are ordered low → high elevation. Closed rings end in `Z`; open lines (clipped at the grid
edge) do not. Target size: ideally ≤ 150 KB gzipped per study.

## `elevation.bin`

Row-major `Int16` little-endian, `cols × rows` values matching `grid`. Value = elevation in
**decimeters** (meters × 10, rounded). `-32768` = nodata / water. Used for the survey-point
readout (bilinear interpolation) and relief mode.

## `static.svg`

Self-contained SVG with no script and no external references. `viewBox` equals the default
viewport (rotation applied). Uses the site palette directly (terrain paper background, lichen
contours, ink index contours, fog bands). Must look finished on its own: it is the no-JS and
reduced-motion fallback and the first paint. Target ≤ 150–250 KB uncompressed if practical.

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
- **`static.svg`** has `viewBox="x y w h"` of the viewport, `preserveAspectRatio="xMidYMid slice"`,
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
