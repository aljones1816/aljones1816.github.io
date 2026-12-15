"""Truthful derivatives of the contour surface, published for the render layer.

Nothing here is styling: these are measured properties of the same smoothed land surface the
contours are traced on. The render layer (src/components/terrain/render/) decides how, or
whether, to draw them.

- slope classes: every contour is split into runs by the local slope at its vertices, so a
  renderer can weight a line by how steep the ground under it is (and thin crowded lines).

Light and shadow are not published (v3): the render layer computes them in the browser from
elevation.bin, for the real sun or moon over the place at the moment of viewing.
"""
from __future__ import annotations

import numpy as np
from scipy import ndimage as ndi

from . import geometry as G

SLOPE_BREAKS_DEG = (4.0, 9.0, 18.0)       # classes 0: <4°, 1: 4–9°, 2: 9–18°, 3: ≥18°


def slope_deg(z: np.ndarray, cell: float) -> np.ndarray:
    gy, gx = np.gradient(z, cell)
    return np.degrees(np.arctan(np.hypot(gx, gy)))


def sample(a: np.ndarray, xy: np.ndarray) -> np.ndarray:
    """Bilinear sample at grid units (cell centres at +0.5)."""
    return ndi.map_coordinates(a, [xy[:, 1] - 0.5, xy[:, 0] - 0.5], order=1, mode="nearest")


def split_by_class(xy: np.ndarray, cls: np.ndarray) -> list[tuple[int, np.ndarray]]:
    """Split a polyline into runs of one class. Classes are median-filtered over 5 vertices so a
    run does not flicker; neighbouring runs share their end vertex, so nothing is lost."""
    k = cls.astype(int)
    if len(k) > 5:
        k = np.round(ndi.median_filter(k.astype(float), size=5, mode="nearest")).astype(int)
    runs, s = [], 0
    for i in range(1, len(k) + 1):
        if i == len(k) or k[i] != k[s]:
            seg = xy[s:min(i, len(xy) - 1) + 1]
            if len(seg) >= 2:
                runs.append((int(k[s]), seg))
            s = i
    return runs


def contour_runs(paths: list[np.ndarray], slope: np.ndarray) -> list[str]:
    """Path data per slope class for one level's (simplified) contour lines."""
    by = [[] for _ in range(len(SLOPE_BREAKS_DEG) + 1)]
    for xy in paths:
        cls = np.digitize(sample(slope, xy), SLOPE_BREAKS_DEG)
        if (cls == cls[0]).all():
            by[int(cls[0])].append(xy)  # one class: keep closed rings closed
            continue
        for k, seg in split_by_class(xy, cls):
            by[k].append(seg)
    return [G.to_path(p) for p in by]
