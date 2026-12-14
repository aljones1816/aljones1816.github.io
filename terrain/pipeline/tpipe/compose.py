"""Study geometry: grid sizing from composition, geo affine fit, static SVG rendering."""
from __future__ import annotations

import math

import numpy as np

from . import geometry as G
from .dem import Grid

PALETTE = {
    "terrain": "#E7E8DE",   # terrain paper (background)
    "lichen": "#84998B",    # ordinary contours
    "ink": "#263D41",       # index contours, grid, shoreline
    "fog": "#D2D9CB",       # band fill
    "limestone": "#F1EFE6", # band fill
    "water": "#D3DBD4",     # quiet water tone: a cool, visible step below the paper (land)
}


def rotated_half_extent(w: float, h: float, deg: float) -> tuple[float, float]:
    t = math.radians(deg)
    c, s = abs(math.cos(t)), abs(math.sin(t))
    return (w * c + h * s) / 2, (w * s + h * c) / 2


def view_corners(vp: dict, deg: float, shift=(0.0, 0.0)) -> np.ndarray:
    """Grid-space corners of the terrain visible in the viewport when the terrain is rotated
    `deg` clockwise on screen about the viewport centre."""
    cx = vp["x"] + vp["w"] / 2 + shift[0]
    cy = vp["y"] + vp["h"] / 2 + shift[1]
    t = math.radians(-deg)
    pts = []
    for dx, dy in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
        px, py = dx * vp["w"] / 2, dy * vp["h"] / 2
        pts.append((cx + px * math.cos(t) - py * math.sin(t), cy + px * math.sin(t) + py * math.cos(t)))
    return np.array(pts)


def layout(vw: int, vh: int, deg: float, drift: tuple[float, float], margin: int = 10):
    """Grid size and viewport placement so the rotated viewport stays inside the grid over the drift."""
    hx, hy = rotated_half_extent(vw, vh, deg)
    dx, dy = drift
    cols = int(math.ceil(2 * hx + abs(dx) + 2 * margin))
    rows = int(math.ceil(2 * hy + abs(dy) + 2 * margin))
    cx = margin + hx + max(0.0, -dx)
    cy = margin + hy + max(0.0, -dy)
    vp = {"x": round(cx - vw / 2, 1), "y": round(cy - vh / 2, 1), "w": vw, "h": vh}
    return cols, rows, vp


def fit_geo(grid: Grid, n: int = 25) -> dict:
    xs, ys = np.meshgrid(np.linspace(0, grid.cols, n), np.linspace(0, grid.rows, n))
    xs, ys = xs.ravel(), ys.ravel()
    lon, lat = grid.grid_to_lonlat(xs, ys)
    A = np.column_stack([np.ones_like(xs), xs, ys])
    (a, b, c), *_ = np.linalg.lstsq(A, lon, rcond=None)
    (d, e, f), *_ = np.linalg.lstsq(A, lat, rcond=None)
    err = max(np.abs(A @ [a, b, c] - lon).max(), np.abs(A @ [d, e, f] - lat).max())
    return {"a": float(a), "b": float(b), "c": float(c), "d": float(d), "e": float(e), "f": float(f),
            "maxErrorDeg": float(err)}


def utm_grid_lines(grid: Grid, x0, y0, x1, y1, spacing_m: float):
    """Vertical/horizontal projected-grid lines (grid units) inside [x0,x1]x[y0,y1]."""
    lines = []
    e0 = grid.origin_x + x0 * grid.cell
    e1 = grid.origin_x + x1 * grid.cell
    for E in np.arange(math.ceil(e0 / spacing_m) * spacing_m, e1, spacing_m):
        x = (E - grid.origin_x) / grid.cell
        lines.append(f"M{x:.1f} {y0:.1f}V{y1:.1f}")
    n0 = grid.origin_y - y1 * grid.cell
    n1 = grid.origin_y - y0 * grid.cell
    for N in np.arange(math.ceil(n0 / spacing_m) * spacing_m, n1, spacing_m):
        y = (grid.origin_y - N) / grid.cell
        lines.append(f"M{x0:.1f} {y:.1f}H{x1:.1f}")
    return "".join(lines)


def grid_spacing_for(width_m: float) -> float:
    for s in (250, 500, 1000, 2000, 5000):
        if width_m / s <= 14:
            return s
    return 10000


def render_static_svg(*, grid: Grid, surface, levels: list[float], index_interval: float,
                      bands: list[tuple[float, float]], vp: dict, deg: float, simplify_tol: float,
                      min_area: float, band_styles=None, style: dict | None = None) -> tuple[str, dict]:
    """Self-contained static artwork of the default viewport. Geometry is recomputed from a crop of the
    surface that just covers the rotated viewport, so file size tracks what is visible."""
    st = {"contour": 0.75, "index": 1.3, "indexOpacity": 0.82, "contourOpacity": 1.0,
          "grid": 0.5, "gridOpacity": 0.13, "shore": 0.9, "shoreOpacity": 0.5}
    st.update(style or {})
    corners = view_corners(vp, deg)
    pad = 4
    c0 = max(0, int(math.floor(corners[:, 0].min())) - pad)
    c1 = min(grid.cols, int(math.ceil(corners[:, 0].max())) + pad)
    r0 = max(0, int(math.floor(corners[:, 1].min())) - pad)
    r1 = min(grid.rows, int(math.ceil(corners[:, 1].max())) + pad)
    z = surface.smooth[r0:r1, c0:c1]
    water = surface.water[r0:r1, c0:c1]
    off = (r0, c0)
    bw, bh = c1 - c0, r1 - r0

    def p(paths):
        return G.to_path(G.simplify(paths, simplify_tol, min_area, 1.5))

    cx, cy = vp["x"] + vp["w"] / 2, vp["y"] + vp["h"] / 2
    out = []
    out.append(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vp["x"]} {vp["y"]} {vp["w"]} {vp["h"]}" '
               f'preserveAspectRatio="xMidYMid slice">')
    out.append("<style>path{fill:none;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}"
               f".c{{stroke:{PALETTE['lichen']};stroke-width:{st['contour']}px;stroke-opacity:{st['contourOpacity']}}}"
               f".i{{stroke:{PALETTE['ink']};stroke-width:{st['index']}px;stroke-opacity:{st['indexOpacity']}}}"
               f".g{{stroke:{PALETTE['ink']};stroke-width:{st['grid']}px;stroke-opacity:{st['gridOpacity']}}}"
               f".s{{stroke:{PALETTE['ink']};stroke-width:{st['shore']}px;stroke-opacity:{st['shoreOpacity']}}}"
               "</style>")
    # paper covers the whole viewBox regardless of rotation
    big = max(vp["w"], vp["h"]) * 2
    out.append(f'<rect x="{cx - big:.1f}" y="{cy - big:.1f}" width="{2 * big:.1f}" height="{2 * big:.1f}" '
               f'fill="{PALETTE["terrain"]}"/>')
    out.append(f'<g transform="rotate({deg:g} {cx:.1f} {cy:.1f})">' if deg else "<g>")
    stats = {"paths": 0}
    if water.any():
        wf = G.mask_field(water)
        wd = p(G.iso_rings(wf, 0.5, (bw, bh), off))
        out.append(f'<path d="{wd}" style="fill:{PALETTE["water"]};fill-rule:evenodd;stroke:none"/>')
    band_styles = band_styles or [(PALETTE["fog"], 0.55), (PALETTE["fog"], 0.95), (PALETTE["limestone"], 0.9)]
    for k, (lo, hi) in enumerate(bands):
        rings = G.iso_rings(z, lo, (bw, bh), off)
        if hi is not None and hi < np.nanmax(z):
            rings += G.iso_rings(z, hi, (bw, bh), off)
        col, op = band_styles[min(k, len(band_styles) - 1)]
        out.append(f'<path d="{p(rings)}" style="fill:{col};fill-opacity:{op};fill-rule:evenodd;stroke:none"/>')
    spacing = grid_spacing_for(vp["w"] * grid.cell)
    out.append(f'<path class="g" d="{utm_grid_lines(grid, c0, r0, c1, r1, spacing)}"/>')
    ordinary, index = [], []
    for lv in levels:
        d = p(G.iso_lines(z, lv, off))
        if not d:
            continue
        (index if abs(lv % index_interval) < 1e-6 else ordinary).append(d)
    out.append(f'<path class="c" d="{"".join(ordinary)}"/>')
    out.append(f'<path class="i" d="{"".join(index)}"/>')
    if water.any():
        sd = p(G.iso_lines(G.mask_field(water), 0.5, off))
        out.append(f'<path class="s" d="{sd}"/>')
    out.append("</g></svg>")
    stats["gridSpacingMeters"] = spacing
    stats["crop"] = [c0, r0, c1, r1]
    return "".join(out), stats
