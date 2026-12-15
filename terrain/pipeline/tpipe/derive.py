"""Truthful derivatives of the contour surface, published for the render layer.

Nothing here is styling: these are measured properties of the same smoothed land surface the
contours are traced on. The render layer (src/components/terrain/render/) decides how, or
whether, to draw them.

- slope classes: every contour is split into runs by the local slope at its vertices, so a
  renderer can weight a line by how steep the ground under it is (and thin crowded lines);
- shade: closed rings of the analytic hillshade (sun azimuth 315°, altitude 45°) at fixed
  land-area quantiles, i.e. the darkest q % of the land, for a quiet tonal relief.
"""
from __future__ import annotations

import math

import numpy as np
from scipy import ndimage as ndi

from . import geometry as G

SLOPE_BREAKS_DEG = (4.0, 9.0, 18.0)       # classes 0: <4°, 1: 4–9°, 2: 9–18°, 3: ≥18°
SHADE_QUANTILES = (26, 16, 8)            # % of land area darker than each ring's value
SUN = {"azimuth": 315.0, "altitude": 45.0}


def land_blur(z: np.ndarray, land: np.ndarray, sigma: float) -> np.ndarray:
    if sigma <= 0:
        return z
    w = land.astype(float)
    num = ndi.gaussian_filter(np.where(land, z, 0.0) * w, sigma, mode="nearest")
    den = ndi.gaussian_filter(w, sigma, mode="nearest")
    return np.where(den > 1e-6, num / np.maximum(den, 1e-6), z)


def slope_deg(z: np.ndarray, cell: float) -> np.ndarray:
    gy, gx = np.gradient(z, cell)
    return np.degrees(np.arctan(np.hypot(gx, gy)))


def hillshade(z: np.ndarray, cell: float, ve: float = 1.0) -> np.ndarray:
    """Lambertian illumination (−1…1) of the surface, x east, rows south."""
    gy, gx = np.gradient(z * ve, cell)
    nx, ny = -gx, gy  # normal in (east, north, up) = (−dz/de, −dz/dn, 1), dz/dn = −gy
    n = np.sqrt(nx * nx + ny * ny + 1.0)
    a, e = math.radians(SUN["azimuth"]), math.radians(SUN["altitude"])
    return (nx * math.sin(a) * math.cos(e) + ny * math.cos(a) * math.cos(e) + math.sin(e)) / n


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


def shade_rings(smooth: np.ndarray, water: np.ndarray, cell: float, *, ve: float, sigma: float,
                tol: float, bounds) -> tuple[list[dict], np.ndarray]:
    land = ~water
    hs = hillshade(land_blur(smooth, land, sigma), cell, ve)
    field = np.where(land, hs, 2.0)  # water is never shaded
    out = []
    for q in SHADE_QUANTILES:
        v = float(np.percentile(hs[land], q))
        rings = G.iso_rings(-field, -v, bounds)
        out.append({"q": q, "value": round(v, 4), "d": G.to_path(G.simplify(rings, max(tol, 0.45), 5, 1.5))})
    return out, hs
