# AlanJones.dev — approved terraced terrain redesign
**Decision:** implement the approved Modernist stacked-plate treatment, not shaded relief. This is an implementation handoff, not an invitation to explore a new visual direction.

## 1. Read and run before coding
1. Open `mockups/approved-homepage.html` locally. It is the exact approved interactive mock (standalone wrapper added); scrub its solar arc at morning, noon and afternoon.
2. Compare `mockups/approved-time-studies.png` and `mockups/biome-palette-studies.png` with the live mock.
3. Read `reference/approved-renderer.js`. It is the original reference implementation, not pseudocode.
4. Inspect the existing site's terrain input, projection, time/solar/lunar services, location configuration, controls, responsive layout, and performance before choosing an integration architecture.
5. Preserve the existing page, typography, content, site theme, navigation, time scrubber, animation/pause, carousel and explore interactions. The mock depicts a portion of the mobile page. The synthetic terrain and approximate solar readout in the mock are NOT production data or UI replacements.

## 2. Non-negotiable visual contract
- The land is a 3D stack of exactly **six elevation pigment tiers** (five possible risers). Every shelf is a flat horizontal plane, with a single discrete elevation per contour region. **No inclined terrain faces whatsoever.** A color band must be geometry, not paint applied to a continuous heightmap.
- Each boundary is a vertical wall cut along an organic underlying DEM contour. Preserve realistic coastlines, major landforms, ridges, watersheds, islands and valleys, selectively simplify incidental high-frequency detail.
- The cut faces have permanent lower pigment value and directional lighting. No soft bevels, beveled hill slopes, triangle faceting, isometric block tiles, broad airbrushed slopes, contour outlines, wireframes, or fake extruded stripes.
- Top faces are broad, opaque, matte, flat pigment fields. No slope lighting on the shelf tops. Only legitimate cast shadow and very fine stable paper/ink grain vary the top face.
- Exact starting camera: 25° tilt **from overhead** (65° above horizontal), fixed orthographic camera, 1.4× reference relief; no perspective, orbiting, flyovers, or moving camera when time scrubs. Preserve reference composition, cream ocean/paper negative space and the subtle fade into the page above the terrain. Preserve site-specific framing and north/azimuth coordinate conventions.
- Reproduce the reference plate thickness. A shelf riser is prominent, not just a 1px stroke; in the approved canvas the nominal step is roughly 3.15% of canvas height projected vertically at this tilt (0.172 × 0.31 × 1.4 × sin(25°)). Scale with the visible terrain, not device pixels.
- Cast shadows cross contour boundaries and land on lower **flat** shelves. Sunrise / low sun: elongated directional shadow; noon: short real shadow, but full pigment color plus permanent vertical wall contrast. Light must never bleach the pigments. Do not change the actual sun angle to improve noon.
- Matte paper, no shiny 3D material, no specular highlights, no bright white. Grain is anchored in scene or artwork coordinates and stable through time. No scrolling or random flicker from rendering.
- Retain existing night/lunar feature and ensure a matching terraced treatment at night. Where existing night art uses a theme inversion, preserve that behavior; validate new night pigment choices against the actual site. The approved mock covers daylight only, so moonlit color grading requires owner review, not silent invention.

## 3. Exact reference renderer details
The synthetic reference runs as a Canvas2D software rasterizer at 1050 × 950. Read the supplied JS for exact values. In the reference, a smooth synthetic DEM is sampled onto a grid, transformed in a fixed manner with v = clamp(h^0.9 × 0.89), and quantized to band = min(5, floor(6v)). The reference h is synthetic and already normalized; do not apply this expression blindly to DEM elevations in meters. Reference shelf heights are 0.172 × band. The reference calculates 25° oblique orthographic projection and renders back-to-front vertical strips; cut walls are exposed on downward steps. Approximate rays sample the same quantized surface. Walls always have a darker pigment even under overhead light; tops darken toward palette-specific ink with max cast blend 44%. The exact wall blend is clamp(0.38 − 0.11×facing + 0.17×cast, 0.17, 0.65). Preserve the visual relationships.
- The production implementation can use a GPU mesh, WebGL, canvas rasterization, precomputed vector contours, or another performant equivalent. The approved output—not a particular API—is the contract.
- Preferred mesh: extract DEM superlevel contours at a fixed set of thresholds; clean topology and retain holes/multipart islands; construct nonoverlapping band top polygons at fixed Z, triangulate top polygons without slope, construct continuous vertical walls connecting adjacent Z, assign material per tier. Use depth-tested orthographic rendering to remove painter-order artifacts.
- If using the reference raster technique, replace synthetic height and coast functions with real DEM, land mask, and coordinate transforms. Refine the coarse silhouette and cut walls to be crisp at device DPR. Do not preserve reference raster stepping/strip seams as a design feature.
- No generic Lambertian surface material on the top shelves. Use fixed base pigment plus cast shadow. For walls, use ambient pigment contrast and bounded directional contribution; never add white light.
- Keep DEM preprocessing, geometry build, illumination, palette and presentation as independent stages. Cache stable geography and geometry per landscape; time changes update only the shadow/lighting state. Maintain deterministic rendering across scrubbing. Do not regenerate terrain or jitter contours with time.
- Compute cast shadows against the displayed terraced geometry, using real solar/lunar azimuth and elevation from existing astronomy utilities, in local east/north/up coordinates. Make coordinate orientation explicit and unit-consistent (meter spacing, displayed exaggerated elevation). Exaggeration makes the output a stylized relief, not a scientifically to-scale shadow map. Document this. Never use the toy motion in the reference as production astronomy.

## 4. Real DEM normalization and coastal composition
- Normalize per landscape using a documented fixed elevation domain over the current footprint, not per frame. Start with robust low/high bounds (such as curated min/max, or percentiles rejecting only clearly incidental outliers). Explicitly handle NoData and real sea-level mask; don't treat zero elevation as ocean everywhere. Preserve meaningful relative elevation differences.
- Support optional per-landscape fixed thresholds / vertical scale so very flat coastal or rolling land does not become invisible, but do not turn flat terrain into invented mountains. Keep six levels and consistent aesthetic. If a tier is absent, don't invent geometry to fill it. Record how normalized elevations map back to DEM units; no false geographic claims.
- Use a small, fixed, edge-preserving preprocessing radius only when required. It should be applied before contour extraction, never after quantization. Avoid random displacement and decorrelated noise. Retain correct area, connectivity, recognizable relief and coastline.
- Draw water as page paper/negative space for the approved homepage view, using the actual site's existing water handling if compatible. No rigid rectangular extruded base or floating slabs. Match the mock's organic coast/silhouette and restrained top fade.
- Keep visible artwork full bleed as it is now on mobile. Preserve spacing and annotations from the existing homepage; use the approved mock as an overlay visual reference, not a reimplementation of the surrounding layout.

## 5. Palette system and biome assignment
Use `reference/palettes.json` as the proposed versioned palette catalog, lowest to highest elevation. **California Modernist is exact approved**: #E5D8B5, #D6B253, #C68139, #B94D3B, #4D5B75, #23374E; shadow ink #18293E. Shared daylight paper #EEECE2; annotation accent #A84932; foreground #294747. Existing site theme remains the source of truth for layout/surface tokens; use site values if already defined and verify no perceptible mismatch with mock.

Each landscape receives a stable, explicitly curated biome key, with optional art-direction override. Do not infer a biome from a random terrain frame or make remote LLM calls. Store the metadata with the existing landscape manifest; choose once at build/load time and retain across time-of-day transitions. The taxonomy is an artistic grouping, not a formal scientific biome classification. For ambiguous sites choose a human-curated key. An explicit known override wins; otherwise normalize the biome and match the palette registry; unknown/missing biome falls back to California Modernist. Unknown explicit palette IDs should fail configuration validation. Validate every palette has six opaque hex colors and shadow ink, and biome keys don't overlap.
- Santa Ynez Mountains: `mediterranean` / `modernist`.
- Maine coast: `temperate_coastal` / `maritime`.
- Texas Hill Country: `limestone_hills` / `limestone`.
- Other regions: assign biome based on actual location; the owner may override. The seven additional palettes are proposed art direction, not previously approved selections. Use the provided contact sheet for review.
- Colors are pigments, not shading ramp endpoints. Do not interpolate across bands. They do not have to be literal land cover. Maintain distinct readable tier edges and restrained dark ink. No automatic hue rotation, randomized palettes, or UI palette picker unless separately requested.

## 6. Integration and agent responsibilities
Use Alan's standard multi-agent pattern. Main session is coordinator, architect, test writer and delegator, with independent implementer and verifier roles. Have implementers own isolated branches/worktrees or non-overlapping files. Use lower-tier subagent models where appropriate, never above the coordinator's tier. Verifiers must not mark their own implementation as approved. Main session reviews actual screenshots and tests, not agent summaries alone.

Suggested work packages (adapt to existing repo):
1. **Audit**: identify real DEM ingestion, coordinate conventions, current solar/lunar logic, layout, and current performance. Report files to change and proposed approach.
2. **Geometry + illumination**: build shelf topology and test shadow casting. First run on provided synthetic fixture & golden comparisons, then real terrain. Coordinate stable interfaces with palette integration.
3. **Palette/config**: add catalog, biome metadata, override resolver and validation; test resolver and preservation of all current landscapes.
4. **Frontend integration**: replace terrain renderer behind a feature flag or isolated route; preserve existing controls and theme. Implement responsive crisp rendering, fallback to last completed frame, reduced-motion behavior, and optional worker/GPU acceleration as needed.
5. **Independent verification**: inspect every actual location, compare reference and candidate screenshots at the same framing/lighting, profile CPU/GPU/DPR, verify geographic topology and existing controls.
6. **Approval gate**: do not remove the current renderer/ship production until Alan reviews concrete candidate renders. Present a side-by-side approved mock vs candidate synthetic rendering, at morning, noon, afternoon, plus real locations and the biome assignments. Include a real homepage mobile screenshot at each time, not isolated swatches alone.

## 7. Acceptance tests
### Geometry
- Geometry invariant: top triangle vertices share identical Z for each shelf; wall vertices share contour XY endpoints at distinct Z; no mixed-normal diagonal faces. No vertical gaps, overlaps, invalid polygons or shoreline spikes.
- Quantization boundary tests (below/at/above each threshold), stable results for same DEM; valid NoData/water handling; holes/islands remain; flat terrain doesn't invent features. Test known ridge and valley profiles.
- Camera fixed at 25° from overhead, orthographic. Confirm top face projection, relative rise and width match the approved mock visually.

### Lighting
- Known two-shelf scene under east vs west sun: shadow moves sides, length decreases with rising real solar elevation; shadow crosses shelf pigments. At noon and summer solstice, no whitening or loss of permanent wall contrast. A level shelf with no occluder renders fixed palette color (apart from fine grain).
- Moonlit night mode uses actual lunar geometry and approved night palette/grade, maintains shelf geometry, preserves existing night behavior. With no relevant light, retain the sculptural base; don't invent a moon.
- Stable texture and identical geometry at all hours; no shadow flicker, animation race, or incorrect azimuth on rotation. Existing time slider / play/pause / carousel unaffected.

### Visual and UI
- Golden comparison at 09:18, noon, 16:30 with synthetic terrain and exact Modernist palette. Inspect reference images and HTML at matched aspect and DPR. Require genuine flat shelves, readable vertical risers and no conventional graded hillslope. Ignore unavoidable source renderer aliasing; improve it without altering the aesthetic.
- Real DEM screenshots: every existing landscape in its assigned palette, at morning/noon/afternoon; one summer-solstice noon; night. Check desktop and mobile widths (320, 390, 430, 768, desktop), DPR 1 and 2+, orientation changes.
- Compare site typography, layout, original view framing, accessibility and controls to production baseline. No unrelated homepage redesign.
- Profile on typical mobile and desktop. Aim for responsive scrubbing with latest-frame scheduling (target <= 33 ms per interactive frame if feasible), no input blocking, no excessive GPU memory; measure rather than claim. Lower resolution during drag if needed, settle to crisp final artwork. Reference raster is not a performance target.

## 8. Reference limitations
The approved mock is exact as shown to Alan but uses invented terrain and a toy daily sun trajectory, no real night simulation, and no production UI navigation. The Node fixture renders actual reference pixels and confirms the time control changes the image; static mobile composites are illustrative reconstructions, not captured live browser screenshots. The real site has not been modified or its repository inspected. All additional palettes are starting recommendations. Do not confuse the mock's synthetic terrain label with real Santa Ynez geography.
