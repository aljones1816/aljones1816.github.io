#!/usr/bin/env python3
"""layers.bin: the finer surface the "cut paper" plate is drawn from (render/cut/).

    python terrain/pipeline/layers.py mount-desert-island-01

build.py's grid (95-130 m cells) is right for contours, Explore and Relief, but too coarse for a
plate drawn several pixels to the cell. This reads the same source tiles onto a grid FACTOR times
finer, aligned with build.py's, and writes two grids per study:

  height  half the layer resolution (it is smooth): (height / hi) ^ gamma x 2047, land-only
          smoothed and carried on under the water, so a layer's edge runs cleanly out to the shore
  land    full layer resolution: the share of the cell that is land x 15. The shoreline is its
          half level, so it is placed more finely than the cell

Both are stored as differences from a plane prediction (left + above - above left), which is
what makes the file small once compressed. Layout: height low bytes, height high bytes, land.
The manifest gets `layers` (size, scale) and `assets.layers`; run this again after build.py,
which rewrites the manifest. Reader: src/components/terrain/render/cut/data.ts.
"""
from __future__ import annotations

import gzip
import json
import os
import sys

import numpy as np
from scipy import ndimage as ndi

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tpipe.dem import Grid, read_grid  # noqa: E402
from tpipe.surface import classify_water  # noqa: E402

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
FACTOR = 3           # layer cells per build.py cell, each way (cols and rows must be even)
SMOOTH_M = 75.0      # land-only gaussian: rounds the layers' edges without losing the valleys
LAKE_MIN_M2 = 120_000
GAMMA = {"mount-desert-island-01": 0.8}


def residual(a: np.ndarray) -> np.ndarray:
    """a minus its prediction from the cells to the left, above and above left."""
    p = np.zeros_like(a)
    p[1:, 1:] = a[1:, :-1] + a[:-1, 1:] - a[:-1, :-1]
    p[0, 1:] = a[0, :-1]
    p[1:, 0] = a[:-1, 0]
    return a - p


def main(sid: str) -> None:
    path = os.path.join(REPO, "src/data/terrain", f"{sid}.json")
    with open(path) as f:
        man = json.load(f)
    g = man["grid"]
    cell = g["cellSizeMeters"] / FACTOR
    cols, rows = g["cols"] * FACTOR, g["rows"] * FACTOR
    # Read at half the layer cell, so the land share has something to average.
    fine = Grid(man["projection"], g["originX"], g["originY"], cell / 2, cols * 2, rows * 2)
    tiles = [t.replace("USGS_13_", "") for t in man["source"]["tiles"]]
    raw, _ = read_grid(fine, "13", tiles=tiles)
    water, lakes, _, _ = classify_water(raw, flat_lakes=True, lake_min_area_m2=LAKE_MIN_M2, cell=cell / 2,
                                        min_water_cells=60, min_land_cells=12)
    land = ~water
    z = np.where(land & ~np.isnan(raw), np.maximum(raw, 0), 0.0)
    block = lambda a: a.reshape(rows, 2, cols, 2).mean(axis=(1, 3))  # noqa: E731
    share = block(land.astype(np.float64))
    zc = np.where(share > 0, block(z) / np.maximum(share, 1e-6), 0)
    s = SMOOTH_M / cell
    num, den = ndi.gaussian_filter(zc * share, s), ndi.gaussian_filter(share, s)
    zs = np.where(den > 1e-3, num / np.maximum(den, 1e-3), 0)
    far = den <= 1e-3  # open water: the nearest shore's height, so nothing dips at the coast
    i = ndi.distance_transform_edt(far, return_distances=False, return_indices=True)
    zs = zs[i[0], i[1]]
    hi = float(zs[share > 0.5].max())
    gamma = GAMMA.get(sid, 1.0)
    coarse = zs.reshape(rows // 2, 2, cols // 2, 2).mean(axis=(1, 3))
    h = residual(np.round(np.clip(coarse / hi, 0, 1) ** gamma * 2047).astype(np.int32)).astype(np.int16).view(np.uint16)
    # A light blur takes the grid out of the shoreline.
    m = residual(np.round(ndi.gaussian_filter(share, 0.6) * 15).astype(np.int32)).astype(np.uint8)
    out = (h & 255).astype(np.uint8).tobytes() + (h >> 8).astype(np.uint8).tobytes() + m.tobytes()
    rel = f"/terrain/{sid}/layers.bin"
    with open(os.path.join(REPO, "public", rel.lstrip("/")), "wb") as f:
        f.write(out)
    man["layers"] = {"factor": FACTOR, "cols": cols, "rows": rows, "hi": round(hi, 1), "gamma": gamma,
                     "smoothingMeters": SMOOTH_M, "pipeline": "terrain/pipeline/layers.py"}
    man["assets"]["layers"] = rel
    with open(path, "w") as f:
        json.dump(man, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(sid, f"{cols}x{rows} at {cell:g} m, hi {hi:.0f} m, {len(lakes)} water bodies,",
          f"{len(out) // 1024} KB raw, {len(gzip.compress(out, 9)) // 1024} KB gzip")


if __name__ == "__main__":
    for a in sys.argv[1:]:
        main(a)
