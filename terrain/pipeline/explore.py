"""Regional reconnaissance: render a hillshade + hypsometric overview of a lon/lat box with a
labelled graticule, to find candidate study windows.

    python explore.py --bounds -98.5 30.1 -97.7 30.6 --cell 50 --out /tmp/hill-country.png
"""
from __future__ import annotations

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
from rasterio.warp import transform as warp_transform  # noqa: E402

from tpipe.dem import SOURCE_CRS, Grid, read_grid, utm_epsg  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bounds", nargs=4, type=float, required=True, metavar=("W", "S", "E", "N"))
    ap.add_argument("--cell", type=float, default=50)
    ap.add_argument("--step", type=float, default=0.05, help="graticule spacing, degrees")
    ap.add_argument("--out", required=True)
    ap.add_argument("--dataset", default="13")
    a = ap.parse_args()
    w, s, e, n = a.bounds
    epsg = utm_epsg((w + e) / 2, (s + n) / 2)
    crs = f"EPSG:{epsg}"
    xs, ys = warp_transform(SOURCE_CRS, crs, [w, e, w, e], [s, s, n, n])
    ox, oy = min(xs), max(ys)
    cols = int((max(xs) - ox) / a.cell)
    rows = int((oy - min(ys)) / a.cell)
    g = Grid(crs, ox, oy, a.cell, cols, rows)
    z, used = read_grid(g, a.dataset)
    print("tiles", used, "range", np.nanmin(z), np.nanmax(z), "nan%", np.isnan(z).mean() * 100)
    zz = np.where(np.isnan(z), 0, z)
    dy, dx = np.gradient(zz, a.cell)
    az, alt = np.radians(315), np.radians(45)
    slope = np.arctan(np.hypot(dx, dy))
    aspect = np.arctan2(-dx, dy)
    hs = np.sin(alt) * np.cos(slope) + np.cos(alt) * np.sin(slope) * np.cos(az - aspect)
    water = np.isnan(z) | (z <= 0)
    fig = plt.figure(figsize=(cols / 100, rows / 100), dpi=100)
    ax = fig.add_axes([0, 0, 1, 1])
    lo, hi = np.nanpercentile(z[~water], [1, 99.5]) if (~water).any() else (0, 1)
    ax.imshow(np.clip((zz - lo) / (hi - lo), 0, 1), cmap="gist_earth", vmin=-0.2, vmax=1.2)
    ax.imshow(hs, cmap="gray", alpha=0.55)
    ax.imshow(np.ma.masked_where(~water, water), cmap="Blues", alpha=0.8, vmin=0, vmax=1.5)
    # graticule
    for lon in np.arange(np.ceil(w / a.step) * a.step, e, a.step):
        lats = np.linspace(s, n, 50)
        px, py = warp_transform(SOURCE_CRS, crs, [lon] * 50, lats)
        gx, gy = g.proj_to_grid(px, py)
        ax.plot(gx, gy, color="red", lw=0.5)
        ax.text(gx[-1], 12, f"{lon:.2f}", color="red", fontsize=7)
    for lat in np.arange(np.ceil(s / a.step) * a.step, n, a.step):
        lons = np.linspace(w, e, 50)
        px, py = warp_transform(SOURCE_CRS, crs, lons, [lat] * 50)
        gx, gy = g.proj_to_grid(px, py)
        ax.plot(gx, gy, color="red", lw=0.5)
        ax.text(3, gy[0] - 3, f"{lat:.2f}", color="red", fontsize=7)
    ax.set_xlim(0, cols)
    ax.set_ylim(rows, 0)
    ax.axis("off")
    fig.savefig(a.out)
    print("wrote", a.out, cols, rows)


if __name__ == "__main__":
    main()
