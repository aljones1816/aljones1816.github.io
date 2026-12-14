"""Contour extraction (marching squares), simplification and SVG path serialisation.

Coordinates are grid units: x = column, y = row, (0, 0) at the top-left corner of cell (0, 0),
so the centre of cell (r, c) is (c + 0.5, r + 0.5).
"""
from __future__ import annotations

import numpy as np
from scipy import ndimage as ndi
from shapely.geometry import LineString
from skimage import measure


def _to_grid(rc: np.ndarray, off_r: float = 0.0, off_c: float = 0.0) -> np.ndarray:
    """skimage (row, col) index coords -> (x, y) grid units."""
    return np.column_stack([rc[:, 1] + 0.5 + off_c, rc[:, 0] + 0.5 + off_r])


def iso_lines(z: np.ndarray, level: float, off=(0, 0)) -> list[np.ndarray]:
    """Isolines at `level`. Closed rings have first == last point; lines touching the grid edge are open."""
    return [_to_grid(c, *off) for c in measure.find_contours(z, level) if len(c) >= 2]


def iso_rings(z: np.ndarray, level: float, bounds: tuple[float, float], off=(0, 0)) -> list[np.ndarray]:
    """Closed rings bounding {z >= level}, closed along the array boundary (for fills)."""
    low = np.nanmin(z) - 1e3
    p = np.pad(z, 1, constant_values=low)
    rings = []
    w, h = bounds
    for c in measure.find_contours(p, level):
        xy = _to_grid(c, off[0] - 1, off[1] - 1)
        xy[:, 0] = np.clip(xy[:, 0], off[1], off[1] + w)
        xy[:, 1] = np.clip(xy[:, 1], off[0], off[0] + h)
        rings.append(xy)
    return rings


def mask_field(mask: np.ndarray, sigma: float = 0.8) -> np.ndarray:
    """Soft (0..1) field from a boolean mask, so the 0.5 isoline is a smooth shoreline."""
    f = mask.astype(np.float64)
    return ndi.gaussian_filter(f, sigma, mode="nearest") if sigma > 0 else f


def ring_area(xy: np.ndarray) -> float:
    x, y = xy[:, 0], xy[:, 1]
    return 0.5 * float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))


def path_length(xy: np.ndarray) -> float:
    return float(np.hypot(*np.diff(xy, axis=0).T).sum()) if len(xy) > 1 else 0.0


def is_closed(xy: np.ndarray) -> bool:
    return len(xy) > 3 and np.allclose(xy[0], xy[-1])


def simplify(paths: list[np.ndarray], tol: float, min_area: float = 0.0, min_len: float = 0.0):
    """Douglas-Peucker simplification (tolerance in grid units) + removal of tiny rings/fragments."""
    out = []
    for xy in paths:
        closed = is_closed(xy)
        if closed and abs(ring_area(xy)) < min_area:
            continue
        if not closed and path_length(xy) < min_len:
            continue
        if tol > 0 and len(xy) > 3:
            s = np.asarray(LineString(xy).simplify(tol, preserve_topology=False).coords)
            if closed and len(s) < 4:
                continue
            xy = s
        out.append(xy)
    return out


def _fmt(v: float) -> str:
    s = f"{v:.1f}"
    if s.endswith(".0"):
        s = s[:-2]
    if s == "-0":
        s = "0"
    return s


def to_path(paths: list[np.ndarray]) -> str:
    """Absolute SVG path data: 'M x y L x y x y … Z' per subpath, 1 decimal."""
    parts = []
    for xy in paths:
        closed = is_closed(xy)
        pts = xy[:-1] if closed else xy
        r = np.round(pts, 1)
        # drop consecutive duplicates after rounding
        keep = np.ones(len(r), bool)
        keep[1:] = np.any(np.diff(r, axis=0) != 0, axis=1)
        r = r[keep]
        if len(r) < 2:
            continue
        coords = [f"{_fmt(x)} {_fmt(y)}" for x, y in r]
        parts.append("M" + coords[0] + "L" + " ".join(coords[1:]) + ("Z" if closed else ""))
    return "".join(parts)


def count_points(paths: list[np.ndarray]) -> int:
    return sum(len(p) for p in paths)
