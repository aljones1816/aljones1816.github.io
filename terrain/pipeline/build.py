"""Living Terrain pipeline: build terrain studies from USGS 3DEP elevation data.

    python build.py                        # all production studies in studies.yaml
    python build.py --only santa-ynez-crest
    python build.py --candidates           # curation candidates (candidates.yaml) -> terrain/candidates/
    python build.py --verify               # also run source-raster verification after building

See README.md.
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import hashlib
import json
import math
import os
import ssl
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import numpy as np  # noqa: E402
import yaml  # noqa: E402
from rasterio.warp import transform as warp_transform  # noqa: E402
from scipy import ndimage as ndi  # noqa: E402

from tpipe import derive  # noqa: E402
from tpipe import geometry as G  # noqa: E402
from tpipe.compose import fit_geo, layout, render_static_svg, view_corners  # noqa: E402
from tpipe.dem import DATASETS, SOURCE_CRS, Grid, read_grid, tile_url, utm_epsg  # noqa: E402
from tpipe.surface import prepare  # noqa: E402

REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
CACHE = os.environ.get("TERRAIN_CACHE_DIR", os.path.join(os.path.expanduser("~"), ".cache", "living-terrain"))

REGIONS = {
    "texas-hill-country": "Texas Hill Country",
    "santa-barbara": "Santa Barbara",
    "coastal-maine": "Coastal Maine",
    "central-coast": "California Central Coast",
    "north-coast": "California North Coast",
}
# IANA time zone of each region: the render layer shows the place's local time beside the real
# sun and moon positions it lights the plate with.
REGION_TIME_ZONES = {
    "texas-hill-country": "America/Chicago",
    "santa-barbara": "America/Los_Angeles",
    "coastal-maine": "America/New_York",
    "central-coast": "America/Los_Angeles",
    "north-coast": "America/Los_Angeles",
}


# ----------------------------------------------------------------------------- config

def load_config(path: str) -> list[dict]:
    with open(path) as f:
        cfg = yaml.safe_load(f)
    defaults = cfg.get("defaults", {})
    out = []
    for s in cfg["studies"]:
        d = json.loads(json.dumps(defaults))
        d.update(s)
        out.append(d)
    return out


# ----------------------------------------------------------------------------- provenance

def _ssl_ctx():
    ca = os.environ.get("SSL_CERT_FILE") or os.environ.get("CURL_CA_BUNDLE") or os.environ.get("REQUESTS_CA_BUNDLE")
    return ssl.create_default_context(cafile=ca) if ca else ssl.create_default_context()


def tile_last_modified(url: str) -> str | None:
    try:
        req = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(req, timeout=20, context=_ssl_ctx()) as r:
            lm = r.headers.get("Last-Modified")
        return dt.datetime.strptime(lm, "%a, %d %b %Y %H:%M:%S %Z").date().isoformat() if lm else None
    except Exception as e:  # provenance is best-effort; record the failure
        print(f"  [prov] HEAD failed for {url}: {e}")
        return None


# ----------------------------------------------------------------------------- DEM (cached)

def load_dem(grid: Grid, dataset: str):
    """Warped elevation for the grid, from the cache or the source tiles."""
    key = hashlib.sha1(json.dumps([grid.crs, grid.origin_x, grid.origin_y, grid.cell, grid.cols,
                                   grid.rows, dataset]).encode()).hexdigest()[:16]
    os.makedirs(CACHE, exist_ok=True)
    p = os.path.join(CACHE, f"dem-{key}.npz")
    if os.path.exists(p):
        f = np.load(p, allow_pickle=False)
        return f["z"], [str(t) for t in f["tiles"]]
    z, tiles = read_grid(grid, dataset)
    np.savez_compressed(p, z=z, tiles=np.array(tiles))
    return z, tiles


# ----------------------------------------------------------------------------- helpers

def lonlat_to_grid(grid: Grid, lon, lat):
    px, py = warp_transform(SOURCE_CRS, grid.crs, np.atleast_1d(lon), np.atleast_1d(lat))
    return grid.proj_to_grid(np.array(px), np.array(py))


def pick_levels(zmin: float, zmax: float, interval: float) -> list[float]:
    start = math.floor(zmin / interval) * interval + interval
    return [float(v) for v in np.arange(start, zmax, interval)]


def auto_bands(levels: list[float], index_interval: float, zmax: float) -> list[list[float | None]]:
    """Two quiet bands: an upper-middle fog band and the summit tier."""
    if len(levels) < 6:
        return []
    lo = levels[int(len(levels) * 0.55)]
    mid = levels[int(len(levels) * 0.8)]
    return [[lo, mid], [mid, None]]


def max_exaggeration(relief: float, width_m: float) -> int:
    """Largest vertical exaggeration whose relief stays under 0.3 of the view width. 16x is
    offered only for very low-relief studies (under 100 m of relief, i.e. the Casco Bay islands),
    where 8x still reads almost flat."""
    steps = (1, 2, 4, 8, 16) if relief < 100 else (1, 2, 4, 8)
    best = 1
    for v in steps:
        if v * relief / width_m <= 0.3:
            best = v
    return best


def write(path: str, data: bytes | str):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data.encode() if isinstance(data, str) else data)


# ----------------------------------------------------------------------------- build one study

def build_study(s: dict, *, production: bool, out_root: str) -> dict:
    sid = s["id"]
    print(f"== {sid}")
    dataset = str(s.get("dataset", "13"))
    cell = float(s["cell"])
    vw, vh = s["viewport"]
    deg = float(s.get("rotation", 0))
    drift = tuple(s.get("drift", [0, 0]))
    cols, rows, vp = layout(vw, vh, deg, drift, margin=int(s.get("margin", 10)))
    lon0, lat0 = s["center"]
    epsg = int(s.get("epsg") or utm_epsg(lon0, lat0))
    crs = f"EPSG:{epsg}"
    (px,), (py,) = warp_transform(SOURCE_CRS, crs, [lon0], [lat0])
    vcx, vcy = vp["x"] + vw / 2, vp["y"] + vh / 2
    grid = Grid(crs, float(round(px - vcx * cell)), float(round(py + vcy * cell)), cell, cols, rows)

    raw, tiles = load_dem(grid, dataset)
    # Pinned in studies.yaml (not today's date) so a rebuild is byte-identical.
    retrieved = str(s.get("retrieved_at") or "")
    if production and not retrieved:
        raise SystemExit(f"{sid}: set retrieved_at in studies.yaml (date the source tiles were read)")
    interval = float(s["interval"])
    index_interval = interval * int(s.get("index_every", 5))
    surf = prepare(raw, cell=cell, sigma=float(s.get("sigma", 1.0)), flat_lakes=bool(s.get("flat_lakes", True)),
                   lake_min_area_m2=float(s.get("lake_min_area_m2", 250_000)), interval=interval,
                   sea_noise_m=float(s.get("sea_noise_m", 0.0)))
    land = ~surf.water
    raw = surf.land_z  # unsmoothed land elevation, NaN on water
    if not land.any():
        raise SystemExit(f"{sid}: no land in window")
    zland = raw[land & ~np.isnan(raw)]
    zmin, zmax = float(zland.min()), float(zland.max())
    # contour range: above the highest water surface level so no line traces a lake surface
    levels = pick_levels(max(zmin, 0.0), float(np.nanmax(surf.smooth)), interval)

    tol = float(s.get("simplify", 0.35))
    min_area = float(s.get("min_ring_area", 4))
    # Slope (degrees) of the contour surface: each level is published as runs by slope class
    # (tpipe/derive.py), so the render layer can weight lines by the ground under them.
    slope = derive.slope_deg(surf.smooth, cell)
    level_objs = []
    for lv in levels:
        paths = G.simplify(G.iso_lines(surf.smooth, lv), tol, min_area, 1.5)
        runs = derive.contour_runs(paths, slope)
        if any(runs):
            level_objs.append({"elev": int(lv) if lv.is_integer() else lv,
                               "index": abs(lv % index_interval) < 1e-6, "runs": runs})
    bands_cfg = s.get("bands", [])
    bands = auto_bands([l["elev"] for l in level_objs], index_interval, zmax) if bands_cfg == "auto" else (bands_cfg or [])
    band_objs = []
    for lo, hi in bands:
        rings = G.iso_rings(surf.smooth, lo, (cols, rows))
        if hi is not None:
            rings += G.iso_rings(surf.smooth, hi, (cols, rows))
        band_objs.append({"from": lo, "to": hi, "d": G.to_path(G.simplify(rings, tol, min_area, 1.5))})
    # v3: no shading here. Light is the render layer's: it lights elevation.bin from the real
    # sun or moon over the place at the moment of viewing (src/components/terrain/render/).
    contours = {"version": 3, "cols": cols, "rows": rows, "interval": interval, "indexInterval": index_interval,
                "slopeBreaks": list(derive.SLOPE_BREAKS_DEG),
                "levels": level_objs}
    if band_objs:
        contours["bands"] = band_objs
    if surf.water.any():
        wf = G.mask_field(surf.water)
        contours["water"] = {"d": G.to_path(G.simplify(G.iso_rings(wf, 0.5, (cols, rows)), tol, 2, 1.5))}
        contours["shoreline"] = {"d": G.to_path(G.simplify(G.iso_lines(wf, 0.5), tol, 2, 1.5))}
    for k in ("interval", "indexInterval"):
        if float(contours[k]).is_integer():
            contours[k] = int(contours[k])

    # marker
    m = s.get("marker", {})
    if "lonlat" in m:
        mx, my = lonlat_to_grid(grid, *m["lonlat"])
        mx, my = float(mx[0]), float(my[0])
        if m.get("snap") == "max":
            r = float(m.get("radius_m", 300)) / cell
            rr, cc = np.mgrid[0:rows, 0:cols]
            win = (np.hypot(cc + 0.5 - mx, rr + 0.5 - my) <= r) & land
            zz = np.where(win, np.nan_to_num(raw, nan=-1e9), -1e9)
            r_, c_ = np.unravel_index(np.argmax(zz), zz.shape)
            mx, my = c_ + 0.5, r_ + 0.5
    else:  # highest land cell well inside the default viewport (at both ends of the drift)
        inner = {"x": vp["x"] + 0.15 * vw, "y": vp["y"] + 0.15 * vh, "w": 0.7 * vw, "h": 0.7 * vh}
        cs = view_corners(inner, deg)
        from matplotlib.path import Path
        rr, cc = np.mgrid[0:rows, 0:cols]
        inside = Path(cs).contains_points(np.column_stack([cc.ravel() + 0.5, rr.ravel() + 0.5])).reshape(rows, cols)
        cs1 = view_corners(inner, deg, drift)
        inside &= Path(cs1).contains_points(np.column_stack([cc.ravel() + 0.5, rr.ravel() + 0.5])).reshape(rows, cols)
        zz = np.where(inside & land, np.nan_to_num(raw, nan=-1e9), -1e9)
        r_, c_ = np.unravel_index(np.argmax(zz), zz.shape)
        mx, my = c_ + 0.5, r_ + 0.5
    marker = {"x": round(mx, 1), "y": round(my, 1)}

    # elevation grid: raw resampled elevation (not smoothed), decimetres, water = nodata
    eb = np.where(land & ~np.isnan(raw), np.round(raw * 10), -32768).clip(-32768, 32767).astype("<i2")

    geo = fit_geo(grid)
    assert geo["maxErrorDeg"] < 0.001, f"{sid}: geo affine error {geo['maxErrorDeg']}"
    w, so, e, n = grid.lonlat_bounds()

    # validation of composition
    problems = []
    for t in (0.0, 0.5, 1.0):
        cs = view_corners(vp, deg, (drift[0] * t, drift[1] * t))
        if cs[:, 0].min() < 0 or cs[:, 1].min() < 0 or cs[:, 0].max() > cols or cs[:, 1].max() > rows:
            problems.append(f"viewport leaves grid at drift t={t}")
    for t in (0.0, 1.0):
        cs = view_corners(vp, deg, (drift[0] * t, drift[1] * t))
        from matplotlib.path import Path
        if not Path(cs).contains_point((mx, my)):
            problems.append(f"marker outside viewport at drift t={t}")

    # The art-directed static.svg belongs to the render layer (src/components/terrain/render);
    # only the curation candidates still get the pipeline's plain contour render.
    svg, sstats = ("", {}) if production else render_static_svg(grid=grid, surface=surf, levels=[l["elev"] for l in level_objs],
                                    index_interval=index_interval, bands=bands, vp=vp, deg=deg,
                                    simplify_tol=tol, min_area=min_area, style=s.get("style"))

    marker_elev = float(raw[int(my), int(mx)])
    mlon, mlat = grid.grid_to_lonlat([mx], [my])
    region = s["region"]
    ds = DATASETS[dataset]
    # HTTP Last-Modified of each tile object: when USGS last published that tile, NOT when the
    # lidar was flown (the 1/3" product mosaics lidar projects from several different years).
    published = {t: tile_last_modified(tile_url(t, dataset)) for t in tiles} if production else {}
    manifest = {
        "id": sid,
        "regionId": region,
        "regionName": REGIONS[region],
        "timeZone": REGION_TIME_ZONES[region],
        "title": s["title"],
        "caption": s.get("caption", s["title"]),
        "description": s.get("description", ""),
        "bounds": {"west": round(w, 5), "south": round(so, 5), "east": round(e, 5), "north": round(n, 5)},
        "projection": crs,
        "verticalDatum": "NAVD88",
        "elevationUnits": "meters",
        "source": {
            "name": ds["name"],
            "url": tile_url(tiles[0], dataset),
            "urls": [tile_url(t, dataset) for t in tiles],
            "tiles": [f"{ds['prefix']}{t}" for t in tiles],
            "retrievedAt": retrieved or None,
            "tilePublishedAt": max([d for d in published.values() if d], default=None),
            "tilesPublishedAt": {f"{ds['prefix']}{t}": d for t, d in published.items()},
            "tilePublishedNote": "HTTP Last-Modified date of each tile in the USGS staged-products bucket, i.e. "
                                 "when the tile was last published. Not an acquisition date: the 1/3 arc-second "
                                 "product mosaics lidar and other source projects collected in different years.",
            "sourceCrs": "EPSG:4269 (NAD83 geographic), NAVD88 heights",
            "originalResolutionMeters": ds["resolution_m"],
            "license": "Public domain (USGS)",
            "access": "HTTP range reads of the Cloud Optimized GeoTIFF via GDAL /vsicurl/",
        },
        "processing": {
            "cellSizeMeters": cell,
            "smoothing": f"land-only normalized gaussian, sigma={s.get('sigma', 1.0)} cells ({float(s.get('sigma', 1.0)) * cell:g} m)",
            "simplification": f"Douglas-Peucker, tolerance {tol} grid units ({tol * cell:g} m); rings < {min_area} cells² and fragments < 1.5 cells dropped",
            "transformations": [
                f"warped from EPSG:4269 to {crs} (GDAL warper)",
                f"resampled ({'average' if cell >= 1.5 * ds['resolution_m'] else 'bilinear'}) from ~{ds['resolution_m']} m to {cell:g} m",
                "nodata and elevation <= 0 m classified as water (ocean); no bathymetry",
                *surf.notes,
                "contours by marching squares (scikit-image) on the smoothed surface",
                f"contours split into runs by surface slope class (breaks {', '.join(f'{b:g}°' for b in derive.SLOPE_BREAKS_DEG)})",
                "elevation.bin holds the resampled, unsmoothed land elevation",
            ],
            "waterBodies": surf.lakes,
            "pipeline": "terrain/pipeline/build.py",
        },
        "grid": {"cols": cols, "rows": rows, "cellSizeMeters": cell, "originX": grid.origin_x, "originY": grid.origin_y},
        "geo": {k: (round(v, 10) if k != "maxErrorDeg" else float(f"{v:.3g}")) for k, v in geo.items()},
        "elevation": {
            "min": round(zmin, 1), "max": round(zmax, 1),
            "contourInterval": int(interval) if interval.is_integer() else interval,
            "indexContourInterval": int(index_interval) if index_interval.is_integer() else index_interval,
            "levelCount": len(level_objs),
            "maxExaggeration": max_exaggeration(zmax - max(zmin, 0), vw * cell),
        },
        "water": {"present": bool(surf.water.any()),
                  "rule": "elevation <= 0 m or nodata treated as water; hydro-flattened lake/river surfaces "
                          "detected as water at their surface level; no bathymetry"},
        "composition": {
            "viewport": vp,
            "defaultRotation": deg,
            "drift": {"dx": drift[0], "dy": drift[1]},
            "cycleSeconds": int(s.get("cycle_seconds", 120)),
            "marker": marker,
            "markerLabel": s.get("marker", {}).get("label"),
            "markerElevation": round(marker_elev, 1),
            "palette": None,
        },
        "assets": {
            "staticArtwork": f"/terrain/{sid}/static.svg",
            "contours": f"/terrain/{sid}/contours.json",
            "elevationGrid": f"/terrain/{sid}/elevation.bin",
        },
    }

    cj = json.dumps(contours, separators=(",", ":"))
    stats = {
        "id": sid, "cols": cols, "rows": rows, "levels": len(level_objs), "zmin": zmin, "zmax": zmax,
        "contoursBytes": len(cj), "contoursGzip": len(gzip.compress(cj.encode(), 9)),
        "svgBytes": len(svg), "svgGzip": len(gzip.compress(svg.encode(), 9)),
        "binBytes": eb.nbytes, "binGzip": len(gzip.compress(eb.tobytes(), 9)),
        "markerElev": marker_elev, "markerLonLat": [float(mlon[0]), float(mlat[0])],
        "geoErr": geo["maxErrorDeg"], "problems": problems, "lakes": surf.lakes, "tiles": tiles,
        "widthKm": vw * cell / 1000, "heightKm": vh * cell / 1000,
    }
    if production:
        write(os.path.join(REPO, "public", "terrain", sid, "contours.json"), cj)
        write(os.path.join(REPO, "public", "terrain", sid, "elevation.bin"), eb.tobytes())
        write(os.path.join(REPO, "src", "data", "terrain", f"{sid}.json"), json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    else:
        write(os.path.join(out_root, "svg", f"{sid}.svg"), svg)
    print(f"  grid {cols}x{rows} @ {cell:g} m ({stats['widthKm']:.1f}x{stats['heightKm']:.1f} km view), "
          f"z {zmin:.0f}–{zmax:.0f} m, {len(level_objs)} levels @ {interval:g} m, "
          f"contours {stats['contoursGzip'] / 1024:.0f} KB gz, svg {len(svg) / 1024:.0f} KB, "
          f"marker {marker_elev:.0f} m, geo err {geo['maxErrorDeg']:.2e}°"
          + (f"  PROBLEMS: {problems}" if problems else ""))
    return {"manifest": manifest, "stats": stats, "study": s, "grid": grid, "raw": raw, "eb": eb}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config")
    ap.add_argument("--candidates", action="store_true")
    ap.add_argument("--only", nargs="*")
    ap.add_argument("--verify", action="store_true")
    a = ap.parse_args()
    production = not a.candidates
    cfg = a.config or os.path.join(HERE, "candidates.yaml" if a.candidates else "studies.yaml")
    studies = load_config(cfg)
    if a.only:
        studies = [s for s in studies if s["id"] in a.only]
    out_root = os.path.join(REPO, "terrain", "candidates")
    results = [build_study(s, production=production, out_root=out_root) for s in studies]
    if production and not a.only:
        write(os.path.join(REPO, "src", "data", "terrain", "index.json"),
              json.dumps({"studies": [r["manifest"]["id"] for r in results]}, indent=2) + "\n")
    if not production:
        meta = [{**r["stats"], "notes": r["study"].get("notes", ""), "title": r["study"]["title"],
                 "region": r["study"]["region"], "interval": r["study"]["interval"], "cell": r["study"]["cell"],
                 "sigma": r["study"].get("sigma"), "rotation": r["study"].get("rotation", 0),
                 "bounds": r["manifest"]["bounds"], "center": r["study"]["center"]} for r in results]
        existing = {}
        mp = os.path.join(out_root, "candidates.json")
        if a.only and os.path.exists(mp):
            existing = {m["id"]: m for m in json.load(open(mp))}
        for m in meta:
            existing[m["id"]] = m
        order = [s["id"] for s in load_config(cfg)]
        write(mp, json.dumps([existing[i] for i in order if i in existing], indent=1, default=float))
    if a.verify and production:
        import verify
        sys.argv = [sys.argv[0]] + (["--only", *a.only] if a.only else [])
        verify.main()


if __name__ == "__main__":
    main()
