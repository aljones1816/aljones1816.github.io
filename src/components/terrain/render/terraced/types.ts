/**
 * Terraced relief — shared interface (coordinator-owned; change only with the coordinator).
 *
 * The approved stacked-plate treatment (Dec 2026 handoff): six flat elevation shelves cut along
 * real DEM contours, vertical walls between them, a fixed 25°-from-overhead orthographic camera,
 * cast shadows from the real sun or moon falling across the flat shelves, biome pigments.
 *
 * Stages are independent and pure (no DOM), so the worker, the build and the tests share them:
 *   quantize.ts  DEM (decimetres, NODATA) → smoothed Field (metres, NaN water) → TierGrid
 *   shadow.ts    TierGrid + Light → cast-shadow fraction per tier cell
 *   light.ts     Sky (render/sun.ts) → Light + night amount (no invented moon)
 *   raster.ts    Field + TierGrid + shadow + Grade → oblique RGBA image placed in grid units
 *   palettes.ts  palettes.json catalog, biome resolver, validation
 *
 * Units and axes: grid units (1 = one DEM cell) for x, y and shelf height z alike, so cast
 * shadows are computed against the displayed (exaggerated) geometry with real sun angles.
 * x grows east, y grows south (north = −y). Azimuth is degrees clockwise from true north, as
 * render/sun.ts gives it; the horizontal direction toward the light is (sin az, −cos az).
 */

export type RGB = [number, number, number];

/** Six pigment tiers: 0 (lowest land) … 5 (highest). */
export const TIERS = 6;
/** Tier value marking water / NoData (drawn as page paper, never as a shelf). */
export const WATER = 255;
/** Camera tilt from overhead, degrees (65° above the horizon). Fixed; never animated. */
export const TILT_DEG = 25;
/** Shelf step as a fraction of the frame's ground depth (grid units per tier = STEP_OF_FRAME ×
 * frame height). From the approved reference: 0.172 × 0.31 × 1.4 / 0.87 ≈ 0.0858, which projects
 * to ≈3.15 % of the plate height per riser at 25°. A stylised relief, not to scale. */
export const STEP_OF_FRAME = 0.0858;
/** Cast-shadow blend toward the palette ink on shelf tops at full shadow (reference: 0.44). */
export const CAST_MAX = 0.44;

/** Per-study quantisation. Fixed per landscape (never per frame). Elevations in metres. */
export interface TerraceSpec {
  /** Fixed normalisation domain: v = clamp((m − lo) / (hi − lo)) ^ gamma. */
  lo: number;
  hi: number;
  gamma: number;
  /** Five strictly increasing tier boundaries in normalised v, in (0, 1). tier = count of
   * thresholds ≤ v. Default: [1/6, 2/6, 3/6, 4/6, 5/6]. */
  thresholds: number[];
  /** Land-only Gaussian pre-smoothing (cells) applied to the DEM before quantisation. */
  sigma: number;
  /** Shelf step height, grid units per tier. */
  step: number;
}

/** Smoothed elevation, metres, cell-centred (cell (c, r) is at (c + .5, r + .5)). NaN = water. */
export interface Field {
  cols: number;
  rows: number;
  h: Float32Array;
}

/** Tier per sub-cell sample: `sub` samples per grid unit on each axis; sample (i, j) is at grid
 * position ((i + .5) / sub, (j + .5) / sub). Values 0…5 or WATER. */
export interface TierGrid {
  cols: number;
  rows: number;
  sub: number;
  tiers: Uint8Array; // (cols·sub) × (rows·sub), row-major
}

/** A light in the sky. strength 0…1 scales how far cast shadows reach full depth (moon phase,
 * twilight). altitude in degrees above the horizon. */
export interface Light {
  azimuth: number;
  altitude: number;
  strength: number;
}

/** Colour grade for one frame: pigments lowest→highest, shadow ink, page paper (water). night
 * 0…1 darkens the pigments toward the ink for the provisional moonlit plate. */
export interface Grade {
  pigments: RGB[];
  ink: RGB;
  paper: RGB;
  night: number;
}

/** Where an image sits in grid units (an SVG <image> x/y/width/height). */
export interface Placement {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TerraceImage {
  rgba: Uint8ClampedArray;
  w: number;
  h: number;
  place: Placement;
}

export interface RenderOptions {
  /** Output pixels per grid unit. */
  scale: number;
  /** Ground rectangle to render, grid units (usually the whole grid). */
  view: Placement;
  /** Ground row that stays fixed under the tilt (the frame centre): Y = yc + (y − yc)·cos t − z·sin t. */
  yc: number;
  /** Degrees from overhead; default TILT_DEG. 0 gives the plan view (Explore). */
  tilt?: number;
  /** Cast shadow per TierGrid sample (castShadow's output and that grid's `sub`); omit: none. */
  shadow?: { sub: number; data: Float32Array };
  /** The light that cast it (wall facing); null: sculptural base only (walls at facing 0). */
  light: Light | null;
  grade: Grade;
}

/* Function contract (implemented in the sibling modules; tests import these names):
 *
 * quantize.ts
 *   normalize(m: number, spec: TerraceSpec): number            // 0…1, clamped; NaN for NaN
 *   tierOf(m: number, spec: TerraceSpec): number               // 0…5, WATER for NaN
 *   field(data: Int16Array, cols: number, rows: number, sigma: number): Field
 *       // decimetres → metres; NODATA (−32768) → NaN; land-only normalised Gaussian (sigma 0 =
 *       // identity); water never bleeds into land and stays NaN
 *   tierGrid(f: Field, spec: TerraceSpec, sub: number): TierGrid
 *       // bilinear sample of f at each sub-sample centre (NaN if any contributing land weight is
 *       // missing → nearest land sample, WATER only where the sample is in water), then tierOf
 *   defaultSpec(f: Field, rect: Placement, frameH: number): TerraceSpec
 *       // robust fixed domain over rect: lo = max(0, p1 of land), hi = p99.5 of land, gamma 1,
 *       // even thresholds, sigma 1, step = STEP_OF_FRAME × frameH
 *
 * shadow.ts
 *   castShadow(g: TierGrid, step: number, light: Light | null): Float32Array
 *       // per sample 0…1 (× light.strength); march toward the light over the shelf heights
 *       // tier × step; soft edge over ~¼ step of clearance; a shelf never shadows itself;
 *       // all zeros for null light, water samples 0
 *
 * light.ts
 *   skyLight(sky: Sky | null): { light: Light | null; night: number }
 *       // sun by day (strength 1 above ~3°, fading to 0 at the horizon), the moon by night
 *       // (strength ∝ illuminated fraction, fading in over its first 10° of altitude), null
 *       // when neither is up or sky is null; night = sky.night (0 for null)
 *
 * raster.ts
 *   renderTerraces(f: Field, spec: TerraceSpec, o: RenderOptions): TerraceImage
 *       // tiers evaluated at output resolution from f (crisp edges at any scale), shelf tops
 *       // flat pigment × cast shadow toward ink (≤ CAST_MAX), walls on downward steps with
 *       // darkness clamp(0.38 − 0.11·facing + 0.17·cast, 0.17, 0.65), stable grain anchored
 *       // in grid coordinates, water/outside = paper. Image covers o.view projected.
 *
 * palettes.ts
 *   CATALOG                                    // palettes.json, validated on import
 *   validateCatalog(c): void                   // throws on any violation
 *   resolvePalette(art: { biome?: string | null; paletteId?: string | null }): ResolvedPalette
 *   hexRgb(hex: string): RGB
 *   gradeFor(p: ResolvedPalette, night: number, paper?: RGB): Grade
 */
