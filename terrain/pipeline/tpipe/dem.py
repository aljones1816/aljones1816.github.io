"""DEM access: windowed reads of USGS 3DEP GeoTIFF tiles, warped onto a local UTM grid.

Tiles are Cloud Optimized GeoTIFFs on the public USGS S3 bucket. We read them over HTTP range
requests through GDAL's /vsicurl/ driver, so only the blocks covering a study are fetched.
Set TERRAIN_DEM_DIR to a directory of locally downloaded tiles to read from disk instead.
"""
from __future__ import annotations

import math
import os
from dataclasses import dataclass

import numpy as np
import rasterio
import rasterio.errors
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.vrt import WarpedVRT
from rasterio.warp import transform as warp_transform

# GDAL settings for efficient range reads of COGs.
os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif")
os.environ.setdefault("GDAL_HTTP_MULTIRANGE", "YES")
os.environ.setdefault("GDAL_HTTP_MERGE_CONSECUTIVE_RANGES", "YES")
os.environ.setdefault("GDAL_CACHEMAX", "512")

DATASETS = {
    "13": {
        "name": "USGS 3D Elevation Program (3DEP) 1/3 arc-second DEM",
        "base": "https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/current",
        "prefix": "USGS_13_",
        "resolution_m": 10,
    },
    "1": {
        "name": "USGS 3D Elevation Program (3DEP) 1 arc-second DEM",
        "base": "https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1/TIFF/current",
        "prefix": "USGS_1_",
        "resolution_m": 30,
    },
}

SOURCE_CRS = "EPSG:4269"  # NAD83 geographic; vertical NAVD88


def tile_url(tile: str, dataset: str = "13") -> str:
    d = DATASETS[dataset]
    return f"{d['base']}/{tile}/{d['prefix']}{tile}.tif"


def tile_path(tile: str, dataset: str = "13") -> str:
    local = os.environ.get("TERRAIN_DEM_DIR")
    d = DATASETS[dataset]
    if local:
        p = os.path.join(local, f"{d['prefix']}{tile}.tif")
        if os.path.exists(p):
            return p
    return "/vsicurl/" + tile_url(tile, dataset)


def tiles_for_bounds(west: float, south: float, east: float, north: float) -> list[str]:
    """3DEP 1x1 degree tiles (named by NW corner) intersecting a lon/lat box."""
    out = []
    for lat_n in range(math.floor(south) + 1, math.ceil(north) + 1):
        for lon_w in range(math.ceil(-east), math.ceil(-west) + 1):
            # tile n{lat_n}w{lon_w} covers lat [lat_n-1, lat_n], lon [-lon_w, -lon_w+1]
            if -lon_w < east and -lon_w + 1 > west:
                out.append(f"n{lat_n:02d}w{lon_w:03d}")
    return sorted(set(out))


def utm_epsg(lon: float, lat: float) -> int:
    """NAD83 / UTM zone EPSG code (northern hemisphere, CONUS)."""
    zone = int((lon + 180) // 6) + 1
    return 26900 + zone


@dataclass
class Grid:
    crs: str
    origin_x: float  # projected x of the top-left corner of cell (0,0)
    origin_y: float  # projected y of the top-left corner of cell (0,0)
    cell: float
    cols: int
    rows: int

    @property
    def transform(self):
        return from_origin(self.origin_x, self.origin_y, self.cell, self.cell)

    def grid_to_proj(self, x, y):
        """Grid units (x=col, y=row, 0 at top-left corner) -> projected coordinates."""
        return self.origin_x + np.asarray(x) * self.cell, self.origin_y - np.asarray(y) * self.cell

    def proj_to_grid(self, px, py):
        return (np.asarray(px) - self.origin_x) / self.cell, (self.origin_y - np.asarray(py)) / self.cell

    def grid_to_lonlat(self, x, y):
        px, py = self.grid_to_proj(x, y)
        lon, lat = warp_transform(self.crs, SOURCE_CRS, np.atleast_1d(px).ravel(), np.atleast_1d(py).ravel())
        return np.array(lon), np.array(lat)

    def lonlat_bounds(self, n: int = 21):
        xs = np.linspace(0, self.cols, n)
        ys = np.linspace(0, self.rows, n)
        bx = np.concatenate([xs, xs, np.zeros(n), np.full(n, self.cols)])
        by = np.concatenate([np.zeros(n), np.full(n, self.rows), ys, ys])
        lon, lat = self.grid_to_lonlat(bx, by)
        return float(lon.min()), float(lat.min()), float(lon.max()), float(lat.max())


def grid_from_center(lon: float, lat: float, width_m: float, height_m: float, cell: float,
                     epsg: int | None = None) -> Grid:
    """A north-up UTM grid of approximately width_m x height_m centred on lon/lat."""
    epsg = epsg or utm_epsg(lon, lat)
    crs = f"EPSG:{epsg}"
    (cx,), (cy,) = warp_transform(SOURCE_CRS, crs, [lon], [lat])
    cols = int(round(width_m / cell))
    rows = int(round(height_m / cell))
    ox = round((cx - cols * cell / 2) / cell) * cell
    oy = round((cy + rows * cell / 2) / cell) * cell
    return Grid(crs, float(ox), float(oy), float(cell), cols, rows)


def read_grid(grid: Grid, dataset: str = "13", tiles: list[str] | None = None,
              resampling: str | None = None) -> tuple[np.ndarray, list[str]]:
    """Warp the DEM onto `grid`. Returns (float32 array with NaN for nodata, tiles used)."""
    w, s, e, n = grid.lonlat_bounds()
    tiles = tiles or tiles_for_bounds(w, s, e, n)
    src_res = DATASETS[dataset]["resolution_m"]
    if resampling is None:
        resampling = "average" if grid.cell >= 1.5 * src_res else "bilinear"
    rs = getattr(Resampling, resampling)
    out = np.full((grid.rows, grid.cols), np.nan, dtype=np.float32)
    used = []
    for t in tiles:
        try:
            src = rasterio.open(tile_path(t, dataset))
        except rasterio.errors.RasterioIOError:
            print(f"  [dem] tile {t} not available in dataset {dataset}; skipping")
            continue
        with src:
            with WarpedVRT(src, crs=grid.crs, transform=grid.transform, width=grid.cols,
                           height=grid.rows, resampling=rs, src_nodata=src.nodata,
                           nodata=np.nan, dtype="float32") as vrt:
                a = vrt.read(1)
        a = a.astype(np.float32)
        a[a < -1000] = np.nan  # guard against unflagged nodata (-999999)
        fill = np.isnan(out) & ~np.isnan(a)
        if fill.any():
            out[fill] = a[fill]
            used.append(t)
    return out, used


def sample_lonlat(lon, lat, dataset: str = "13") -> np.ndarray:
    """Sample source DEM elevations (nearest source cell) at lon/lat points, straight from the tiles."""
    lon = np.atleast_1d(lon)
    lat = np.atleast_1d(lat)
    out = np.full(lon.shape, np.nan)
    for i, (lo, la) in enumerate(zip(lon, lat)):
        t = tiles_for_bounds(lo - 1e-9, la - 1e-9, lo + 1e-9, la + 1e-9)[0]
        with rasterio.open(tile_path(t, dataset)) as src:
            v = next(src.sample([(lo, la)]))[0]
            out[i] = np.nan if v == src.nodata or v < -1000 else float(v)
    return out
