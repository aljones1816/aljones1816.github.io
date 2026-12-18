// Terraced relief: golden comparison against the approved reference (dev only, not built).
//
//   node scripts/terraced-golden.mjs <out-dir>
//
// Node ≥ 22 (imports the production TypeScript stages with type stripping); `sharp` for PNG.
// 1. Runs the approved renderer itself (terrain/reference/terraced/render-golden.cjs) for the
//    Modernist palette at 09:18, 12:00 and 16:30 → reference-<time>.png.
// 2. Builds a production Field from the reference's own synthetic height() / coast() (copied
//    below), with the reference's v = clamp(h^0.9 × 0.89) pre-applied so lo 0, hi 1, gamma 1 and
//    even thresholds give its bands; lights it with the reference's toy sun converted to the
//    production convention (ray (sin az, −cos az) ⇒ compass azimuth = az° mod 360; altitude =
//    asin(alt)); renders it with renderTerraces at the reference framing (1050 × 950, 3 px per
//    grid unit, the same placement and fade) → candidate-<time>.png, side-<time>.png (reference |
//    candidate) and crop-<time>.png (a 3× nearest-neighbour detail of both).
//    Known, deliberate differences: production shadows use isotropic grid units (the reference's
//    u and v scales differ, so its shadows run ≈ 20 % longer east–west and ≈ 13 % shorter
//    north–south than the same sun gives here) and the same reach cap (MAX_REACH_STEPS = 4.5, the reference's own ≈ 4.5 shelf
//    heights) but a fixed ground penumbra (PENUMBRA) where the reference eases by clearance;
//    production tiers are evaluated at output resolution and antialiased.
// 3. Every shipped study with its production spec (studies.ts), biome palette, oblique crop and
//    framing under the real sun at 09:18 / 12:00 / 16:30 local on 18 Dec 2026, plus Santa Ynez
//    at the June solstice's solar noon and at night → study-<id>-<moment>.png (the frame at rest).
//    Night is graded by gradeFor (the provisional moonlit grade; raster.ts never re-grades).
// 4. Timings for Santa Ynez over its production crop at scale 3, 4 and 5 (printed).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { tierGrid } from "../src/components/terrain/render/terraced/quantize.ts";
import { geometry, image, lighting } from "../src/components/terrain/render/terraced/plate.ts";
import { obliqueView, terracedSpec, terracedYc } from "../src/components/terrain/render/terraced/studies.ts";
import { compose } from "../src/components/terrain/render/study.ts";
import { treatmentFor } from "../src/components/terrain/render/treatments.ts";
import { castShadow } from "../src/components/terrain/render/terraced/shadow.ts";
import { renderTerraces } from "../src/components/terrain/render/terraced/raster.ts";
import { skyLight } from "../src/components/terrain/render/terraced/light.ts";
import { resolvePalette } from "../src/components/terrain/render/terraced/palettes.ts";
import { STEP_OF_FRAME } from "../src/components/terrain/render/terraced/types.ts";
import { skyAt } from "../src/components/terrain/render/sun.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.resolve(process.argv[2] || "terraced-golden");
mkdirSync(out, { recursive: true });
const catalog = JSON.parse(readFileSync(path.join(root, "src/components/terrain/render/terraced/palettes.json"), "utf8"));
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const modernist = catalog.palettes.modernist;
const W = 1050, H = 950, S = 3;
const REF_PAPER = [238, 236, 226];
const grade = { pigments: modernist.pigments.map(rgb), ink: rgb(modernist.shadowInk), paper: REF_PAPER, night: 0 };
const TIMES = [["0918", 9.3], ["1200", 12], ["1630", 16.5]];

const png = (data, w, h, ch, file) => sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width: w, height: h, channels: ch } }).png().toFile(path.join(out, file));

// ── 1. Reference frames, from the approved renderer itself.
const refDir = path.join(out, ".reference-ppm");
execFileSync(process.execPath, [path.join(root, "terrain/reference/terraced/render-golden.cjs"), refDir, "modernist"], { stdio: "inherit" });
const refName = { "0918": "morning", "1200": "noon", "1630": "afternoon" };
const readPPM = (file) => {
  const b = readFileSync(file);
  const header = `P6\n${W} ${H}\n255\n`;
  return new Uint8Array(b.subarray(header.length));
};

// ── 2. The reference's synthetic terrain (copied verbatim from approved-renderer.js).
const cl = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v)), mix = (a, b, t) => a + (b - a) * t, ss = (a, b, x) => { const t = cl((x - a) / (b - a)); return t * t * (3 - 2 * t); };
function hash(x, y) { let n = Math.imul(x + 721, 374761393) + Math.imul(y + 183, 668265263); n = Math.imul(n ^ (n >>> 13), 1274126177); return ((n ^ (n >>> 16)) >>> 0) / 4294967295; }
function noise(x, y) { let a = Math.floor(x), b = Math.floor(y), u = x - a, v = y - b; u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v); return mix(mix(hash(a, b), hash(a + 1, b), u), mix(hash(a, b + 1), hash(a + 1, b + 1), u), v); }
function fb(x, y) { return 0.58 * noise(x, y) + 0.28 * noise(x * 2.1 + 7, y * 2.1) + 0.14 * noise(x * 4.3, y * 4.3 + 3); }
function coast(x) { return 0.86 + 0.035 * Math.sin(x * 10) + 0.018 * Math.sin(x * 23 + 1) + 0.025 * (noise(x * 17, 3) - 0.5); }
function height(x, y) {
  let warp = (fb(x * 4 + 4, y * 4) - 0.5) * 0.15;
  let a = 0.28 + 0.09 * Math.sin(x * 5.5) + 0.045 * Math.sin(x * 14 + 1);
  let b = 0.53 + 0.08 * Math.sin(x * 6.4 + 1) + 0.028 * Math.sin(x * 20);
  let ridge = Math.exp(-Math.pow((y + warp - a) / 0.18, 2)) + 0.68 * Math.exp(-Math.pow((y + warp - b) / 0.13, 2));
  let valley = Math.abs(2 * noise(x * 12 + noise(x * 4, y * 6) * 2.8, y * 5) - 1);
  let tributary = Math.abs(2 * noise(x * 23 + noise(x * 8, y * 8) * 2, y * 9) - 1);
  return Math.max(0, ridge * (0.45 + 0.35 * valley + 0.12 * tributary + 0.24 * fb(x * 5, y * 7)) * ss(-0.1, 0.14, y) * ss(0, 0.19, coast(x) - y));
}

// Reference framing: canvas x ↔ u = (x/W + .04445)/1.0889; canvas y of ground v at shelf b is
// (65/710 + (v − .5)·.87·cos t + .44 − b·.172·.31·1.4·sin t)·H. At S px per grid unit the ground
// spans U = 1.0889·W/S units in u and V = .87·H/S in v; the shelf step is STEP_OF_FRAME·V.
const U = (1.0889 * W) / S, V = (0.87 * H) / S;
const cols = Math.ceil(U), rows = Math.ceil(V);
const fh = new Float32Array(cols * rows);
for (let r = 0; r < rows; r++) {
  for (let c = 0; c < cols; c++) {
    const u = Math.min(1, (c + 0.5) / U), v = (r + 0.5) / V;
    fh[r * cols + c] = v > coast(u) || v > 1 ? NaN : cl(Math.pow(height(u, v), 0.9) * 0.89);
  }
}
const synth = { cols, rows, h: fh };
const synthSpec = { lo: 0, hi: 1, gamma: 1, thresholds: [1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6], sigma: 0, step: STEP_OF_FRAME * V };
const view = { x: (0.04445 / 1.0889) * U, y: 0, w: W / S, h: rows };
const yc = V / 2;
const Y0 = (65 / 710 + 0.44) * H; // canvas row of ground v = .5 at z = 0
const fadeAt = (y) => 1 - ss(H * 0.09, H * 0.27, y);
const synthGrid = tierGrid(synth, synthSpec, 2);

function toySun(t) {
  const alt = 0.08 + 0.85 * Math.sin(((t - 6) / 12) * Math.PI);
  const az = mix(-1.5, 1.5, (t - 6) / 12);
  return { azimuth: (((az * 180) / Math.PI) % 360 + 360) % 360, altitude: (Math.asin(alt) * 180) / Math.PI, strength: 1 };
}

const label = (text, x) => `<text x="${x}" y="28" font-family="monospace" font-size="20" fill="#294747">${text}</text>`;
for (const [tag, hour] of TIMES) {
  const light = toySun(hour);
  const shadow = { sub: 2, data: castShadow(synthGrid, synthSpec.step, light) };
  const img = renderTerraces(synth, synthSpec, { scale: S, view, yc, light, shadow, grade });
  const cand = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) cand.set(REF_PAPER, i * 3);
  const offY = Math.round(Y0 + (img.place.y - yc) * S);
  for (let r = 0; r < img.h; r++) {
    const y = r + offY;
    if (y < 0 || y >= H) continue;
    for (let x = 0; x < Math.min(W, img.w); x++) {
      const s = (r * img.w + x) * 4, d = (y * W + x) * 3;
      cand[d] = img.rgba[s];
      cand[d + 1] = img.rgba[s + 1];
      cand[d + 2] = img.rgba[s + 2];
    }
  }
  for (let y = 0; y < H; y++) {
    const f = fadeAt(y);
    if (f <= 0) continue;
    for (let x = 0; x < W; x++) for (let ch = 0; ch < 3; ch++) { const d = (y * W + x) * 3 + ch; cand[d] = Math.round(mix(cand[d], REF_PAPER[ch], f)); }
  }
  const ref = readPPM(path.join(refDir, `modernist-${refName[tag]}.ppm`));
  await png(ref, W, H, 3, `reference-${tag}.png`);
  await png(cand, W, H, 3, `candidate-${tag}.png`);
  const side = new Uint8Array(W * 2 * H * 3);
  for (let y = 0; y < H; y++) {
    side.set(ref.subarray(y * W * 3, (y + 1) * W * 3), y * W * 6);
    side.set(cand.subarray(y * W * 3, (y + 1) * W * 3), y * W * 6 + W * 3);
  }
  const overlay = Buffer.from(`<svg width="${2 * W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${label(`APPROVED REFERENCE ${tag}`, 16)}${label(`CANDIDATE (renderTerraces) ${tag} · sun ${light.azimuth.toFixed(0)}° / ${light.altitude.toFixed(0)}°`, W + 16)}</svg>`);
  await sharp(Buffer.from(side.buffer), { raw: { width: 2 * W, height: H, channels: 3 } }).composite([{ input: overlay }]).png().toFile(path.join(out, `side-${tag}.png`));
  // Detail: the same 320 × 240 window of both, 3× nearest neighbour.
  const cx = 330, cy = 330, cw = 320, chh = 240;
  const crop = new Uint8Array(cw * 2 * chh * 3);
  for (let y = 0; y < chh; y++) {
    crop.set(ref.subarray(((cy + y) * W + cx) * 3, ((cy + y) * W + cx + cw) * 3), y * cw * 6);
    crop.set(cand.subarray(((cy + y) * W + cx) * 3, ((cy + y) * W + cx + cw) * 3), y * cw * 6 + cw * 3);
  }
  await sharp(Buffer.from(crop.buffer), { raw: { width: 2 * cw, height: chh, channels: 3 } }).resize(cw * 6, chh * 3, { kernel: "nearest" }).png().toFile(path.join(out, `crop-${tag}.png`));
  console.log(`synthetic ${tag}: sun ${light.azimuth.toFixed(1)}° az, ${light.altitude.toFixed(1)}° alt → side-${tag}.png`);
}

// ── 3. The shipped studies: production specs, palettes, crop and framing, under the real sun.
// Each study's frame (render/study.ts compose) at 09:18, 12:00 and 16:30 local on 18 Dec 2026,
// plus Santa Ynez at solar noon on the June solstice and at 23:00 (moonlit). Exactly the live
// plate's path: plate.ts geometry → lighting (castShadow, gradeFor) → image over obliqueView.
const DEC_UTC_OFFSET = { "America/Los_Angeles": 8, "America/Chicago": 6, "America/New_York": 5 }; // standard time
const ids = JSON.parse(readFileSync(path.join(root, "src/data/terrain/index.json"), "utf8")).studies;
const geos = new Map();
for (const id of ids) {
  const m = JSON.parse(readFileSync(path.join(root, `src/data/terrain/${id}.json`), "utf8"));
  const bin = readFileSync(path.join(root, `public/terrain/${id}/elevation.bin`));
  const dem = new Int16Array(m.grid.cols * m.grid.rows);
  for (let i = 0; i < dem.length; i++) dem[i] = bin.readInt16LE(i * 2);
  const { view, drift } = compose(m, treatmentFor(id, "terraced"));
  const spec = terracedSpec(id);
  const yc = terracedYc(id, view);
  const palette = resolvePalette({ biome: m.composition.biome, paletteId: m.composition.palette });
  const cx = view.x + view.w / 2, cy = view.y + view.h / 2;
  const lon = m.geo.a + m.geo.b * cx + m.geo.c * cy, lat = m.geo.d + m.geo.e * cx + m.geo.f * cy;
  const geo = geometry(dem, m.grid.cols, m.grid.rows, spec);
  const crop = obliqueView(spec, yc, view, drift, m.grid);
  geos.set(id, { m, geo, palette, view, crop, yc, lat, lon });
  const off = DEC_UTC_OFFSET[m.timeZone];
  const moments = [["0918", 9, 18], ["1200", 12, 0], ["1630", 16, 30]].map(([tag, h, mi]) => [`dec18-${tag}`, new Date(Date.UTC(2026, 11, 18, h + off, mi))]);
  if (id === "santa-ynez-crest-01") moments.push(["jun21-solar-noon", new Date("2026-06-21T20:00:00Z")], ["dec18-2300-night", new Date("2026-12-19T07:00:00Z")]);
  console.log(`${id} spec ${JSON.stringify(spec)} crop ${JSON.stringify(crop)}`);
  for (const [tag, at] of moments) {
    const sky = skyAt(at, lat, lon);
    const L = lighting(geo, palette, sky);
    const img = image(geo, L, { scale: S, view: crop, yc });
    // The frame only, as the plate shows it at rest (drift 0).
    const fw = Math.round(view.w * S), fh = Math.round(view.h * S);
    const fx = Math.round((view.x - img.place.x) * S), fy = Math.round((view.y - img.place.y) * S);
    const px = new Uint8Array(fw * fh * 4).fill(255);
    for (let r = 0; r < fh; r++) {
      const sy = r + fy;
      if (sy < 0 || sy >= img.h) continue;
      for (let c = 0; c < fw; c++) {
        const sx = c + fx;
        if (sx < 0 || sx >= img.w) continue;
        px.set(img.rgba.subarray((sy * img.w + sx) * 4, (sy * img.w + sx) * 4 + 4), (r * fw + c) * 4);
      }
    }
    await png(px, fw, fh, 4, `study-${id}-${tag}.png`);
    const l = L.light;
    const what = l ? `${sky.sun.altitude > 0 ? "sun" : "moon"} ${l.azimuth.toFixed(1)}° / ${l.altitude.toFixed(1)}° × ${l.strength.toFixed(2)}` : "no light";
    console.log(`  ${tag}: ${what} → study-${id}-${tag}.png`);
  }
}

// ── 4. Timings (Santa Ynez): geometry once, then per lighting change the shadow and the oblique
// image over the production crop, at scale 3 and at the device-matched scales of a 390 px phone
// at DPR 3 (≈ 4) and a 1440 px desktop at DPR 2 (≈ 5).
const timeIt = (fn, n = 5) => {
  fn();
  const ts = [];
  let r;
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    r = fn();
    ts.push(performance.now() - t0);
  }
  ts.sort((a, b) => a - b);
  return [ts[n >> 1], r];
};
{
  const { m, palette, crop, yc, lat, lon } = geos.get("santa-ynez-crest-01");
  const sky = skyAt(new Date("2026-12-18T17:18:00Z"), lat, lon);
  const spec = terracedSpec("santa-ynez-crest-01");
  const bin = readFileSync(path.join(root, "public/terrain/santa-ynez-crest-01/elevation.bin"));
  const raw = new Int16Array(m.grid.cols * m.grid.rows);
  for (let i = 0; i < raw.length; i++) raw[i] = bin.readInt16LE(i * 2);
  const [tGeo, geo] = timeIt(() => geometry(raw, m.grid.cols, m.grid.rows, spec), 3);
  const [tLight, L] = timeIt(() => lighting(geo, palette, sky));
  for (const scale of [3, 4, 5]) {
    const [tImg, im] = timeIt(() => image(geo, L, { scale, view: crop, yc }), 3);
    console.log(`timing scale ${scale} (${im.w}×${im.h}, ${((im.w * im.h) / 1e6).toFixed(2)} MP): geometry ${tGeo.toFixed(1)} ms (once per spec), lighting ${tLight.toFixed(1)} ms, oblique ${tImg.toFixed(1)} ms; per lighting change ${(tLight + tImg).toFixed(1)} ms`);
  }
}
