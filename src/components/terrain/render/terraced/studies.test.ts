import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TERRACED, terracedSpec, terracedYc, FRAME_H } from "./studies.ts";
import { boundaryMetres, tierOf } from "./quantize.ts";
import { STEP_OF_FRAME, TILT_DEG } from "./types.ts";

const index = JSON.parse(readFileSync(new URL("../../../../data/terrain/index.json", import.meta.url), "utf8")) as { studies: string[] };

test("every production study has a curated terraced spec", () => {
  for (const id of index.studies) assert.ok(TERRACED[id], `missing terraced spec for ${id}`);
});

test("specs are fixed, valid and keep the approved riser proportion", () => {
  for (const [id, { spec }] of Object.entries(TERRACED)) {
    assert.ok(spec.hi > spec.lo, id);
    assert.ok(spec.gamma > 0, id);
    assert.equal(spec.thresholds.length, 5, id);
    for (let k = 1; k < 5; k++) assert.ok(spec.thresholds[k] > spec.thresholds[k - 1], id);
    assert.ok(spec.sigma >= 2 && spec.sigma <= 5, `${id} sigma ${spec.sigma}`);
    const k = TERRACED[id].stepK ?? 1;
    assert.ok(k > 0.4 && k <= 1, `${id} stepK ${k}`);
    assert.ok(Math.abs(spec.step - STEP_OF_FRAME * FRAME_H * k) < 1e-9, id);
    // Boundaries in metres rise, and a value at each boundary is in the tier above it.
    const b = boundaryMetres(spec);
    for (let k = 0; k < 5; k++) {
      if (k) assert.ok(b[k] > b[k - 1], id);
      const m = b[k] + 1e-6 * (spec.hi - spec.lo);
      assert.equal(tierOf(m + 1e-3, spec), k + 1, `${id} boundary ${k}`);
      assert.equal(tierOf(b[k] - 1e-3 * (spec.hi - spec.lo), spec), k, `${id} below boundary ${k}`);
    }
  }
  assert.deepEqual(terracedSpec("no-such-study").thresholds.length, 5);
});

test("terracedYc puts the frame centre (or `back` units north of it) at the frame centre", () => {
  const c = Math.cos((TILT_DEG * Math.PI) / 180);
  const view = { y: 18, h: 284 };
  const yf = view.y + view.h / 2;
  for (const id of Object.keys(TERRACED)) {
    const yc = terracedYc(id, view);
    // Ground row g0 seen at the frame centre: yf = yc + (g0 − yc)·cos t.
    const g0 = yc + (yf - yc) / c;
    assert.ok(Math.abs(g0 - (yf - (TERRACED[id].back ?? 0))) < 1e-9, id);
  }
});
