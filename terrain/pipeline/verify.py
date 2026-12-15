"""Verify production studies against the source rasters, from the files on disk.

    python verify.py            # all studies in src/data/terrain/index.json
    python verify.py --only casco-bay-01

For each study:
  1. geo affine: re-derive lon/lat exactly (pyproj via rasterio) at random grid points and compare
     with the manifest's linear `geo` approximation (must be < 0.001°).
  2. round trip: pick the marker and several random land points in the default viewport, convert
     grid -> lon/lat with the manifest `geo`, sample the ORIGINAL 3DEP tile at that lon/lat, and
     compare with elevation.bin (bilinear, as the component does). Tolerance accounts for the
     resampling from ~10 m to the study cell size on sloping ground: 2 m + cell * local slope.
     A point outside it passes only if elevation.bin is within the same tolerance of the source
     mean over the cell or over the bilinear read's footprint (coarse cells are area averages:
     narrow peaks flatten).
  3. marker plausibility: the marker elevation (elevation.bin and source maximum within 150 m)
     must fall in the study's `expect` range from studies.yaml.
Writes terrain/pipeline/verification.json.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import numpy as np  # noqa: E402
import rasterio  # noqa: E402
import yaml  # noqa: E402

from tpipe.dem import Grid, tile_path, tiles_for_bounds  # noqa: E402

REPO = os.path.abspath(os.path.join(HERE, "..", ".."))


def load_bin(man):
    g = man["grid"]
    path = os.path.join(REPO, "public", man["assets"]["elevationGrid"].lstrip("/"))
    a = np.fromfile(path, dtype="<i2").reshape(g["rows"], g["cols"])
    return np.where(a == -32768, np.nan, a / 10.0)


def bilinear(z, x, y):
    """Sample at grid units (x, y); cell centres are at (c + 0.5, r + 0.5)."""
    fx, fy = x - 0.5, y - 0.5
    c0, r0 = int(np.floor(fx)), int(np.floor(fy))
    tx, ty = fx - c0, fy - r0
    v = 0.0
    for dr, wr in ((0, 1 - ty), (1, ty)):
        for dc, wc in ((0, 1 - tx), (1, tx)):
            r = min(max(r0 + dr, 0), z.shape[0] - 1)
            c = min(max(c0 + dc, 0), z.shape[1] - 1)
            v += wr * wc * z[r, c]
    return float(v)


def geo_apply(geo, x, y):
    return geo["a"] + geo["b"] * x + geo["c"] * y, geo["d"] + geo["e"] * x + geo["f"] * y


def source_sample(lon, lat, radius_m=0.0, how="max"):
    t = tiles_for_bounds(lon - 1e-9, lat - 1e-9, lon + 1e-9, lat + 1e-9)[0]
    with rasterio.open(tile_path(t)) as src:
        if radius_m <= 0:
            v = float(next(src.sample([(lon, lat)]))[0])
            return None if v < -1000 else v
        dlat = radius_m / 111_320
        dlon = radius_m / (111_320 * np.cos(np.radians(lat)))
        win = rasterio.windows.from_bounds(lon - dlon, lat - dlat, lon + dlon, lat + dlat, src.transform)
        a = src.read(1, window=win.round_offsets().round_lengths(), boundless=True, fill_value=src.nodata)
        a = a[a > -1000]
        return (float(a.max()) if how == "max" else float(a.mean())) if a.size else None


def verify(man, study_cfg, rng):
    out = {"id": man["id"], "checks": []}
    g = man["grid"]
    grid = Grid(man["projection"], g["originX"], g["originY"], g["cellSizeMeters"], g["cols"], g["rows"])
    # 1. geo affine
    xs = rng.uniform(0, g["cols"], 200)
    ys = rng.uniform(0, g["rows"], 200)
    lon, lat = grid.grid_to_lonlat(xs, ys)
    alon, alat = geo_apply(man["geo"], xs, ys)
    err = float(max(np.abs(alon - lon).max(), np.abs(alat - lat).max()))
    out["geoMaxErrorDeg"] = err
    out["geoPass"] = err < 0.001

    # 2. round trip
    z = load_bin(man)
    vp = man["composition"]["viewport"]
    pts = [("marker", man["composition"]["marker"]["x"], man["composition"]["marker"]["y"])]
    tries = 0
    while len(pts) < 7 and tries < 500:
        tries += 1
        x = rng.uniform(vp["x"] + 5, vp["x"] + vp["w"] - 5)
        y = rng.uniform(vp["y"] + 5, vp["y"] + vp["h"] - 5)
        r, c = int(y), int(x)
        if np.isnan(z[max(r - 1, 0):r + 2, max(c - 1, 0):c + 2]).any():
            continue
        pts.append((f"p{len(pts)}", x, y))
    gy, gx = np.gradient(np.nan_to_num(z, nan=0.0), g["cellSizeMeters"])
    slope = np.hypot(gx, gy)
    all_ok = True
    for name, x, y in pts:
        lo, la = geo_apply(man["geo"], x, y)
        src = source_sample(lo, la)
        binv = bilinear(z, x, y)
        tol = 2.0 + g["cellSizeMeters"] * float(slope[min(int(y), g["rows"] - 1), min(int(x), g["cols"] - 1)])
        ok = src is not None and abs(binv - src) <= tol
        # Coarse cells are area averages of the source (dem.warp "average"): a narrow peak or
        # gully is flattened by design, so also accept the source mean over the cell itself (a
        # point at a cell centre, such as a marker snapped to the highest cell) or over the
        # footprint of the bilinear read (the four surrounding cells, one cell out each way).
        cell_mean = mean = None
        if not ok:
            cell_mean = source_sample(lo, la, radius_m=g["cellSizeMeters"] / 2, how="mean")
            mean = source_sample(lo, la, radius_m=g["cellSizeMeters"], how="mean")
            ok = any(v is not None and abs(binv - v) <= tol for v in (cell_mean, mean))
        all_ok &= ok
        out["checks"].append({"point": name, "x": round(x, 2), "y": round(y, 2), "lon": round(lo, 6),
                              "lat": round(la, 6), "source": None if src is None else round(src, 2),
                              "bin": round(binv, 2), "diff": None if src is None else round(binv - src, 2),
                              "tol": round(tol, 1),
                              **({} if cell_mean is None else {"sourceCellMean": round(cell_mean, 2)}),
                              **({} if mean is None else {"sourceBilinearMean": round(mean, 2)}), "pass": bool(ok)})
    out["roundTripPass"] = bool(all_ok)

    # 3. marker plausibility
    m = man["composition"]["marker"]
    lo, la = geo_apply(man["geo"], m["x"], m["y"])
    src_peak = source_sample(lo, la, radius_m=150)
    binv = bilinear(z, m["x"], m["y"])
    exp = study_cfg.get("expect")
    out["marker"] = {"label": man["composition"].get("markerLabel"), "lon": round(lo, 5), "lat": round(la, 5),
                     "binElevation": round(binv, 1), "sourceMaxWithin150m": None if src_peak is None else round(src_peak, 1),
                     "expect": exp}
    out["markerPass"] = bool(exp is None or (exp[0] <= binv <= exp[1] and src_peak is not None and exp[0] <= src_peak <= exp[1] + 20))
    out["pass"] = out["geoPass"] and out["roundTripPass"] and out["markerPass"]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*")
    a = ap.parse_args()
    ids = json.load(open(os.path.join(REPO, "src", "data", "terrain", "index.json")))["studies"]
    cfg = {s["id"]: s for s in yaml.safe_load(open(os.path.join(HERE, "studies.yaml")))["studies"]}
    if a.only:
        ids = [i for i in ids if i in a.only]
    rng = np.random.default_rng(20261214)
    results = []
    for sid in ids:
        man = json.load(open(os.path.join(REPO, "src", "data", "terrain", f"{sid}.json")))
        r = verify(man, cfg.get(sid, {}), rng)
        results.append(r)
        mk = r["marker"]
        diffs = [c["diff"] for c in r["checks"] if c["diff"] is not None]
        print(f"{sid}: {'PASS' if r['pass'] else 'FAIL'}  geo err {r['geoMaxErrorDeg']:.1e}°  "
              f"round-trip |diff| max {max(map(abs, diffs)):.1f} m (median {np.median(np.abs(diffs)):.1f} m) over {len(diffs)} pts  "
              f"marker {mk['label'] or '-'} bin {mk['binElevation']} m / source peak {mk['sourceMaxWithin150m']} m, expect {mk['expect']}")
        for c in r["checks"]:
            if not c["pass"]:
                print("   failed:", c)
    with open(os.path.join(HERE, "verification.json"), "w") as f:
        json.dump(results, f, indent=1)
    if not all(r["pass"] for r in results):
        sys.exit(1)


if __name__ == "__main__":
    main()
