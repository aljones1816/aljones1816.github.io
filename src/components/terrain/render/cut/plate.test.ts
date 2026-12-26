import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { decodeLayers, type Layers } from "./data.ts";
import { colours, displayTan, draw, sheets } from "./plate.ts";
import { CUT, cutView, isCut } from "./studies.ts";
import { SITE_PAPER_HEX } from "../paper.ts";
import { hexRgb } from "../terraced/palettes.ts";

const root = new URL("../../../../../", import.meta.url);
const manifest = (id: string) => JSON.parse(fs.readFileSync(new URL(`src/data/terrain/${id}.json`, root), "utf8"));
const paper = hexRgb(SITE_PAPER_HEX);
const sky = (az: number, alt: number, night = 0) =>
  ({ night, sun: { azimuth: az, altitude: alt }, moon: { azimuth: 0, altitude: -20, fraction: 0 } }) as never;
const spec = { layers: 4, step: 4, relief: 20, ramp: ["#EEEEEE", "#888888"] };

/** A flat square island, one sheet high, in the middle of open water. */
function island(): Layers {
  const n = 80;
  const land = new Uint8Array(n * n);
  for (let y = 30; y < 50; y++) for (let x = 30; x < 50; x++) land[y * n + x] = 15;
  return { land, rest: land, cols: n, rows: n, height: new Uint16Array((n * n) / 4).fill(1300), hCols: n / 2, hRows: n / 2, factor: 1 };
}
const WHOLE = { x: 0, y: 0, w: 80, h: 80 };

test("shadows fall away from the light, whichever side it is on", () => {
  const s = sheets(island(), spec, 2, WHOLE);
  const dark = (az: number, x: number, y: number) => {
    const im = draw(s, spec, sky(az, 20));
    return im.rgba[(y * im.w + x) * 4] < paper[0] - 20;
  };
  // Water just off each shore: [azimuth of the light, point in shadow, point in light].
  for (const [az, sx, sy, lx, ly] of [
    [0, 80, 104, 80, 55], [90, 55, 80, 104, 80], [180, 80, 55, 80, 104], [270, 104, 80, 55, 80],
    [315, 103, 103, 56, 56], [30, 80, 104, 80, 55], [250, 104, 80, 55, 80],
  ] as const) {
    assert.ok(dark(az, sx, sy), `light from ${az}: shadow at ${sx},${sy}`);
    assert.ok(!dark(az, lx, ly), `light from ${az}: none at ${lx},${ly}`);
  }
});

test("a ridge shades the valley beside it, on the side away from the light", () => {
  const n = 80;
  const land = new Uint8Array(n * n).fill(15);
  const height = new Uint16Array((n * n) / 4).fill(300);
  for (let y = 0; y < n / 2; y++) for (let x = 18; x < 22; x++) height[(y * n) / 2 + x] = 2000; // runs north-south
  const s = sheets({ ...island(), land, rest: land, height }, spec, 2, WHOLE);
  const at = (az: number, x: number) => {
    const im = draw(s, spec, sky(az, 20));
    return im.rgba[(80 * im.w + x) * 4];
  };
  // Well beyond the few pixels the sheets' own shadows reach.
  assert.ok(at(90, 48) < at(90, 112) - 20, "light from the east shades the west side");
  assert.ok(at(270, 112) < at(270, 48) - 20, "light from the west shades the east side");
});

test("a ridge's shadow runs longer under a lower sun, and is crisp at its foot, soft far out", () => {
  const n = 160;
  const land = new Uint8Array(n * n).fill(15);
  const height = new Uint16Array((n * n) / 4).fill(300);
  for (let y = 0; y < n / 2; y++) for (let x = 18; x < 22; x++) height[(y * n) / 2 + x] = 2000; // runs north-south
  const s = sheets({ land, rest: land, cols: n, rows: n, height, hCols: n / 2, hRows: n / 2, factor: 1 }, spec, 2, { x: 0, y: 0, w: n, h: n });
  // Light from the west: the row of pixels east of the ridge, against the same ground in the light.
  const row = (alt: number) => {
    const im = draw(s, spec, sky(270, alt));
    const lit = im.rgba[(160 * im.w + 30) * 4];
    return Array.from({ length: 220 }, (_, i) => (lit - im.rgba[(160 * im.w + 96 + i) * 4]) / lit);
  };
  const reach = (r: number[]) => r.filter((v) => v > 0.1).length;
  const edge = (r: number[]) => r.filter((v) => v > 0.03 && v < 0.2).length; // pixels of soft edge
  const [noon, evening, dusk] = [row(50), row(12), row(3)];
  assert.ok(reach(evening) > reach(noon) * 1.5, `evening ${reach(evening)} against noon ${reach(noon)}`);
  assert.ok(reach(dusk) > reach(evening) * 1.5, `dusk ${reach(dusk)} against evening ${reach(evening)}`);
  assert.ok(reach(dusk) < 220, "but it ends on the plate");
  assert.ok(edge(dusk) > edge(noon), `far edge ${edge(dusk)} softer than near ${edge(noon)}`);
});

test("the sea takes a mountain's shadow; an inland study's water and trimmed ground do not", () => {
  const far = (sp: typeof spec & { sea?: boolean }, d = island()) => {
    const im = draw(sheets(d, sp, 2, WHOLE, d.rest === d.land), sp, sky(270, 6));
    const at = (80 * im.w + 100 + 30) * 4; // 15 grid units east of the shore: past any sheet's shadow
    return im.rgba[at] < paper[0] - 8;
  };
  const thin = { ...spec, step: 1 }; // sheets whose own shadows stop well short of that point
  assert.ok(far({ ...thin, sea: true }), "open sea");
  assert.ok(!far(thin), "inland water");
  // The same island as the trimmed part of a wider land: nothing falls on the ground cut away.
  const d = island();
  assert.ok(!far({ ...thin, sea: true }, { ...d, land: new Uint8Array(d.land.length).fill(15) }), "trimmed ground");
});

test("open water is clear, and exactly the page colour where it meets the land", () => {
  const im = draw(sheets(island(), spec, 2, WHOLE), spec, sky(200, 40));
  assert.deepEqual([...im.rgba.slice(0, 4)], [...paper, 0]);
  for (let i = 0; i < im.rgba.length; i += 4) {
    if (im.rgba[i + 3] === 255) continue;
    assert.deepEqual([...im.rgba.slice(i, i + 4)], [...paper, 0]);
  }
  const at = (60 * im.w + 50) * 4; // open water a few pixels off the shore
  assert.deepEqual([...im.rgba.slice(at, at + 4)], [...paper, 255]);
});

test("a lower sun casts longer shadows, but never unbounded ones", () => {
  assert.ok(displayTan(2) < displayTan(20) && displayTan(20) < displayTan(60));
  assert.ok(1 / displayTan(0) < 3);
});

test("the resting crop covers the frame over its drift and stays on the grid", () => {
  const v = cutView({ x: 10, y: 20, w: 320, h: 284 }, [30, -10], { cols: 370, rows: 314 });
  assert.deepEqual(v, { x: 2, y: 2, w: 366, h: 310 });
});

for (const id of Object.keys(CUT)) {
  test(`${id}: data decodes, and every sheet is told apart by day and by night`, () => {
    const m = manifest(id);
    assert.ok(isCut(id, m));
    const d = decodeLayers(fs.readFileSync(new URL("public" + m.assets.layers, root)), m.layers);
    assert.equal(d.cols, m.grid.cols * d.factor);
    assert.equal(d.rows, m.grid.rows * d.factor);
    // No reduce/spread over ~1 M cells: loops only.
    let hi = 0, top = 0;
    for (const v of d.height) if (v > hi) hi = v;
    for (const v of d.land) if (v > top) top = v;
    assert.ok(hi <= 2047 && hi > 1950, `summit ${hi}`);
    assert.equal(top, 15);
    // The resting plate only ever leaves land out, and never reaches the frame's edge.
    const v = m.composition.viewport, f = d.factor;
    for (let i = 0; i < d.land.length; i++) {
      if (d.rest[i] > d.land[i]) assert.fail(`rest exceeds land at ${i}`);
      if (d.rest[i] < 8) continue;
      const x = (i % d.cols) / f, y = Math.floor(i / d.cols) / f;
      if (x < v.x || y < v.y || x > v.x + v.w || y > v.y + v.h) assert.fail(`land outside the frame at ${x},${y}`);
    }
    for (const s of [sky(180, 40), sky(240, 2), sky(0, -30, 1)]) {
      const c = colours(CUT[id], s).sheets;
      const sum = (q: readonly number[]) => q[0] + q[1] + q[2];
      for (let i = 1; i < c.length; i++) assert.ok(sum(c[i - 1]) - sum(c[i]) >= 9, `sheets ${i - 1} and ${i}`);
    }
  });
}
