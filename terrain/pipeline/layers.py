#!/usr/bin/env python3
"""layers.bin: the finer surface the "cut paper" plate is drawn from (render/cut/).

    python terrain/pipeline/layers.py mount-desert-island-01

build.py's grid (95-130 m cells) is right for contours, Explore and Relief, but too coarse for a
plate drawn several pixels to the cell. This reads the same source tiles onto a grid FACTOR times
finer, aligned with build.py's, and writes two grids per study:

  height  half the layer resolution (it is smooth): ((height - lo) / (hi - lo)) ^ gamma x 2047, land-only
          smoothed and carried on under the water, so a layer's edge runs cleanly out to the shore
  land    full layer resolution, two values to a byte. Low four bits: the share of the cell that
          is land x 15. The shoreline is its half level, so it is placed more finely than the
          cell. High four bits: the same for the resting plate, which is trimmed to an outline
          so the study sits on the page as an object, not in a rectangle (see outline())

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
from dataclasses import dataclass

import numpy as np
from scipy import ndimage as ndi

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tpipe.dem import Grid, read_grid  # noqa: E402
from tpipe.surface import classify_water  # noqa: E402

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
FACTOR = 3           # layer cells per build.py cell, each way (cols and rows must be even)
SMOOTH_M = 75.0      # land-only gaussian: rounds the layers' edges without losing the valleys
LAKE_MIN_M2 = 120_000


@dataclass
class Shape:
    """How a study is sheeted and trimmed. Elevations in metres, the rest in build.py cells."""
    lo: float = 0.0        # the lowest sheet's ground
    gamma: float = 1.0
    trim: bool = True      # trim the land the frame cuts to an outline; False leaves it out
    rx: float = 134        # the outline's half width and height, before the terrain bends it
    ry: float = 114
    dx: float = 0          # its centre from the frame's
    dy: float = 0
    bend: float = 0.05     # how far high ground pushes it out and valleys pull it in
    seams: bool = False    # the source has thin seams of land offshore: drop anything under ~100 m wide


SHAPES = {
    # An island needs no trimming: it and its islets, whole, without the mainland's cut pieces.
    "mount-desert-island-01": Shape(gamma=0.8, trim=False),
    "casco-bay-01": Shape(gamma=0.85),
    "lake-travis-01": Shape(lo=150),
    "colorado-river-01": Shape(lo=118),
    "santa-ynez-crest-01": Shape(gamma=0.9, bend=0.035, seams=True),
    "point-arguello-01": Shape(gamma=0.85, bend=0.035, seams=True),
}


def outline(land: np.ndarray, zs: np.ndarray, view: dict, sh: Shape) -> np.ndarray:
    """Land share (0..1) of the resting plate. Pieces of land wholly inside the frame are kept
    whole, on their real shores. Land the frame would cut is trimmed to a rounded outline that
    high ground pushes out and valleys pull in, so the cut follows the country it crosses. Only
    what is shown changes: no height or shoreline is moved."""
    rows, cols = land.shape
    y, x = np.mgrid[0:rows, 0:cols]
    x, y = (x + 0.5) / FACTOR, (y + 0.5) / FACTOR
    u = (x - view["x"] - view["w"] / 2 - sh.dx) / sh.rx
    v = (y - view["y"] - view["h"] / 2 - sh.dy) / sh.ry
    e = (np.abs(u) ** 2.4 + np.abs(v) ** 2.4) ** (1 / 2.4)
    solid = land > 0.5
    lab, n = ndi.label(solid)
    out = np.ones(n + 1, bool)
    box = (x > view["x"] + 3) & (x < view["x"] + view["w"] - 3) & (y > view["y"] + 3) & (y < view["y"] + view["h"] - 3)
    out[np.unique(lab[~box])] = False  # cut by the frame
    mid = ndi.minimum(e, lab, index=np.arange(n + 1))
    out[mid > 0.98] = False            # strays far from the subject
    if sh.trim:                        # or reaches past the outline: trimmed with the rest
        out[ndi.maximum(e, lab, index=np.arange(n + 1)) > 1.04] = False
    out[0] = False
    keep = ndi.binary_dilation(out[lab], iterations=2) & ~(solid & ~out[lab])
    whole = np.where(keep, land, 0)
    if not sh.trim:
        return whole
    h = np.where(solid, zs, 0)
    d = ndi.gaussian_filter(h, 4 * FACTOR) - ndi.gaussian_filter(h, 25 * FACTOR)
    k = ndi.gaussian_filter(1 - e + sh.bend * np.clip(d / (d.std() + 1e-9), -1.5, 1.5), 1.6 * FACTOR) > 0
    lab, _ = ndi.label(k)
    k = ndi.binary_fill_holes(lab == lab[int((view["y"] + view["h"] / 2 + sh.dy) * FACTOR), int((view["x"] + view["w"] / 2 + sh.dx) * FACTOR)])
    # Signed distance to the outline, in layer cells, smoothed: an antialiased, unstepped cut.
    s = ndi.gaussian_filter(ndi.distance_transform_edt(k) - ndi.distance_transform_edt(~k), 1.5)
    return np.maximum(whole, np.minimum(land, np.clip(s + 0.5, 0, 1)))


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
    sh = SHAPES[sid]
    raw, _ = read_grid(fine, "13", tiles=tiles)
    water, lakes, _, _ = classify_water(raw, flat_lakes=True, lake_min_area_m2=LAKE_MIN_M2, cell=cell / 2,
                                        min_water_cells=60, min_land_cells=12)
    land = ~water
    if sh.seams:
        land = ndi.binary_opening(land, np.ones((3, 3)), iterations=3)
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
    coarse = zs.reshape(rows // 2, 2, cols // 2, 2).mean(axis=(1, 3))
    h = residual(np.round(np.clip((coarse - sh.lo) / (hi - sh.lo), 0, 1) ** sh.gamma * 2047).astype(np.int32)).astype(np.int16).view(np.uint16)
    # A light blur takes the grid out of the shoreline.
    shore = ndi.gaussian_filter(share, 0.6)
    rest = outline(shore, zs, man["composition"]["viewport"], sh)
    m = residual(np.round(shore * 15).astype(np.int32) + 16 * np.round(rest * 15).astype(np.int32)).astype(np.uint8)
    out = (h & 255).astype(np.uint8).tobytes() + (h >> 8).astype(np.uint8).tobytes() + m.tobytes()
    rel = f"/terrain/{sid}/layers.bin"
    with open(os.path.join(REPO, "public", rel.lstrip("/")), "wb") as f:
        f.write(out)
    man["layers"] = {"factor": FACTOR, "cols": cols, "rows": rows, "lo": sh.lo, "hi": round(hi, 1), "gamma": sh.gamma,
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
