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
//    north–south than the same sun gives here) and a longer reach cap (10 steps vs ≈ 3.9);
//    production tiers are evaluated at output resolution and antialiased.
// 3. A real study (Santa Ynez, defaultSpec over its frame) under the real sun → study-*.png;
//    the night frame graded by gradeFor (the provisional moonlit grade; raster.ts never re-grades).
// 4. Timings for the full 376 × 312 grid at scale 3 and 2 (printed).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { defaultSpec, field, tierGrid } from "../src/components/terrain/render/terraced/quantize.ts";
import { castShadow } from "../src/components/terrain/render/terraced/shadow.ts";
import { renderTerraces } from "../src/components/terrain/render/terraced/raster.ts";
import { skyLight } from "../src/components/terrain/render/terraced/light.ts";
import { gradeFor, resolvePalette } from "../src/components/terrain/render/terraced/palettes.ts";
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

// ── 3. A real study: Santa Ynez under the real sun.
const meta = JSON.parse(readFileSync(path.join(root, "src/data/terrain/santa-ynez-crest-01.json"), "utf8"));
const bin = readFileSync(path.join(root, "public/terrain/santa-ynez-crest-01/elevation.bin"));
const dem = new Int16Array(meta.grid.cols * meta.grid.rows);
for (let i = 0; i < dem.length; i++) dem[i] = bin.readInt16LE(i * 2);
const rect = { x: 10, y: 18, w: 320, h: 284 };
const lat = (meta.bounds.south + meta.bounds.north) / 2, lon = (meta.bounds.west + meta.bounds.east) / 2;
// defaultSpec's σ = 1 (the contract), and σ = 2 for comparison: real 120 m terrain is far rougher
// than the reference's synthetic field, and σ 1 leaves one-cell spires and slivers.
const studyGrade = { ...grade, paper: rgb(catalog.paper) };
const moments = [
  ["dec18-0918", "2026-12-18T17:18:00Z"],
  ["dec18-1200", "2026-12-18T20:00:00Z"],
  ["dec18-1630", "2026-12-19T00:30:00Z"],
  ["jun21-1300pdt-solar-noon", "2026-06-21T20:00:00Z"],
  ["dec18-2300-night", "2026-12-19T07:00:00Z"],
];
let realSpec, real;
for (const sigma of [1, 2]) {
  const f = field(dem, meta.grid.cols, meta.grid.rows, sigma);
  const spec = { ...defaultSpec(f, rect, rect.h), sigma };
  if (sigma === 1) ((realSpec = spec), (real = f));
  console.log(`santa-ynez spec σ${sigma}`, JSON.stringify(spec));
  const grid = tierGrid(f, spec, 2);
  for (const [tag, iso] of moments) {
    const sky = skyAt(new Date(iso), lat, lon);
    const { light, night } = skyLight(sky);
    const shadow = light ? { sub: 2, data: castShadow(grid, spec.step, light) } : undefined;
    const img = renderTerraces(f, spec, { scale: S, view: rect, yc: rect.y + rect.h / 2, light, shadow, grade: gradeFor(resolvePalette({ biome: meta.composition.biome, paletteId: meta.composition.palette }), night, studyGrade.paper) });
    await png(img.rgba, img.w, img.h, 4, `study-santa-ynez-s${sigma}-${tag}.png`);
    const what = light ? `${light === null ? "" : sky.sun.altitude > 0 ? "sun" : "moon"} ${light.azimuth.toFixed(1)}° / ${light.altitude.toFixed(1)}° × ${light.strength.toFixed(2)}` : "no light";
    console.log(`santa-ynez σ${sigma} ${tag}: ${what}, night ${night.toFixed(2)} → ${img.w}×${img.h}`);
  }
}

// ── 4. Timings: the full study grid, 2× TierGrid shadow.
const timeIt = (fn, n = 7) => {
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
const whole = { x: 0, y: 0, w: meta.grid.cols, h: meta.grid.rows };
const lightT = skyLight(skyAt(new Date("2026-12-18T17:18:00Z"), lat, lon)).light;
const [tField, fT] = timeIt(() => field(dem, meta.grid.cols, meta.grid.rows, 1));
const [tGrid, gT] = timeIt(() => tierGrid(fT, realSpec, 2));
const [tShadow, shT] = timeIt(() => castShadow(gT, realSpec.step, lightT));
for (const scale of [3, 2]) {
  const [tRender, im] = timeIt(() => renderTerraces(fT, realSpec, { scale, view: whole, yc: whole.h / 2, light: lightT, shadow: { sub: 2, data: shT }, grade: studyGrade }));
  console.log(`timing scale ${scale} (${im.w}×${im.h}): field ${tField.toFixed(1)} ms, tierGrid×2 ${tGrid.toFixed(1)} ms, castShadow ${tShadow.toFixed(1)} ms, render ${tRender.toFixed(1)} ms; total ${(tField + tGrid + tShadow + tRender).toFixed(1)} ms (lighting change only: ${(tShadow + tRender).toFixed(1)} ms)`);
}
