"""Surface preparation: water classification, smoothing and contour-ready grids."""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
from scipy import ndimage as ndi


@dataclass
class Surface:
    raw: np.ndarray            # resampled elevation, NaN = nodata (float32, metres)
    water: np.ndarray          # bool, True = water (ocean, lake, river surface)
    smooth: np.ndarray         # smoothed land elevation with water cells set just below their surface
    lakes: list = field(default_factory=list)   # [{level, cells}] hydro-flattened water bodies
    notes: list = field(default_factory=list)   # human-readable processing notes
    land_z: np.ndarray | None = None  # unsmoothed land elevation (NaN on water), specks repaired


def _local_range(z: np.ndarray, size: int = 3) -> np.ndarray:
    zf = np.where(np.isnan(z), -1e9, z)
    hi = ndi.maximum_filter(zf, size=size)
    zf2 = np.where(np.isnan(z), 1e9, z)
    lo = ndi.minimum_filter(zf2, size=size)
    return hi - lo


def classify_water(raw: np.ndarray, *, flat_lakes: bool, lake_min_area_m2: float, cell: float,
                   flat_tol: float = 0.02, min_water_cells: int = 6, min_land_cells: int = 3,
                   sea_noise_m: float = 0.0):
    """Water = nodata or elevation <= 0 (ocean; no bathymetry), plus hydro-flattened inland water.

    3DEP lidar DEMs are hydro-flattened: lake and wide-river surfaces are set to a single
    constant elevation (the water surface at acquisition time). We detect those as large connected
    regions whose 3x3 local range is below `flat_tol` metres, and treat them as water at that level
    rather than contouring the artificial flat surface.
    """
    notes = []
    sea = np.isnan(raw) | (raw <= 0)
    # Optional, per study: cells no higher than `sea_noise_m` are sea too. For cliffed coasts whose
    # near-shore sea carries tile-seam strips of 0-0.1 m "land" (Big Sur); the speck pass below
    # then cleans up what is left.
    if sea_noise_m > 0:
        noise = ~sea & (raw <= sea_noise_m)
        if noise.any():
            sea |= noise
            notes.append(f"{int(noise.sum())} cells at or below {sea_noise_m:g} m treated as sea (near-shore seam noise)")
    lakes = []
    lake_mask = np.zeros_like(sea)
    lake_level = np.full(raw.shape, np.nan)  # surface level of each hydro-flattened body
    if flat_lakes:
        flat = (_local_range(raw) < flat_tol) & ~sea
        lab, n = ndi.label(flat)
        if n:
            sizes = ndi.sum(np.ones_like(raw), lab, index=np.arange(1, n + 1))
            min_cells = lake_min_area_m2 / (cell * cell)
            for i, sz in enumerate(sizes, start=1):
                if sz < min_cells:
                    continue
                m = lab == i
                if (m & ~lake_mask).sum() < 0.5 * m.sum():
                    continue  # already part of a water body found from another flat seed
                level = float(np.median(raw[m]))
                # 1) follow the flattened surface itself (|z - level| <= 0.15 m) through narrow
                #    reaches the 3x3 flatness test misses; 2) take in mixed shoreline cells.
                m = ndi.binary_propagation(m, mask=(np.abs(raw - level) <= 0.15) | m)
                for _ in range(2):
                    ring = ndi.binary_dilation(m) & ~m & ~sea
                    add = ring & (raw <= level + 0.5)
                    if not add.any():
                        break
                    m |= add
                lake_level[m & ~lake_mask] = level
                lake_mask |= m
                lakes.append({"kind": "sea surface" if level <= 1.0 else "lake / river surface",
                              "level": round(level, 2), "cells": int(m.sum()),
                              "areaKm2": round(float(m.sum()) * cell * cell / 1e6, 3)})
        if lakes:
            notes.append(f"{len(lakes)} hydro-flattened water surface(s) detected: "
                         + ", ".join(f"{l['level']} m ({l['areaKm2']} km²)" for l in lakes))
    water = sea | lake_mask

    # Remove specks: tiny water pockets (pits, quarries, nodata dropouts) become land; tiny land
    # specks in open water are kept only if at least `min_land_cells` (islands are the point).
    lab, n = ndi.label(water)
    if n:
        sizes = ndi.sum(np.ones_like(raw), lab, index=np.arange(1, n + 1))
        small = np.isin(lab, np.nonzero(sizes < min_water_cells)[0] + 1)
        if small.any():
            water &= ~small
            notes.append(f"{int(small.sum())} cells of isolated water specks (<{min_water_cells} cells) reclassified as land")
    lab, n = ndi.label(~water)
    if n:
        sizes = ndi.sum(np.ones_like(raw), lab, index=np.arange(1, n + 1))
        small = np.isin(lab, np.nonzero(sizes < min_land_cells)[0] + 1)
        if small.any():
            water |= small
            notes.append(f"{int(small.sum())} cells of land specks (<{min_land_cells} cells) treated as water")
    lake_level[~water] = np.nan
    return water, lakes, lake_level, notes


def prepare(raw: np.ndarray, *, cell: float, sigma: float, flat_lakes: bool = True,
            lake_min_area_m2: float = 250_000, interval: float = 10, sea_noise_m: float = 0.0) -> Surface:
    water, lakes, lake_level, notes = classify_water(raw, flat_lakes=flat_lakes,
                                                    lake_min_area_m2=lake_min_area_m2, cell=cell,
                                                    sea_noise_m=sea_noise_m)
    land = ~water
    z = np.where(land & ~np.isnan(raw), raw, 0.0).astype(np.float64)
    # Land cells that are NaN cannot occur (NaN is water) but reclassified specks need values:
    fix = land & (np.isnan(raw) | (raw <= 0))
    if fix.any():
        idx = ndi.distance_transform_edt(fix | water, return_distances=False, return_indices=True)
        z[fix] = z[idx[0][fix], idx[1][fix]]
        z[fix] = np.maximum(z[fix], 0.1)
    if sigma > 0:
        w = land.astype(np.float64)
        num = ndi.gaussian_filter(z * w, sigma, mode="nearest")
        den = ndi.gaussian_filter(w, sigma, mode="nearest")
        zs = np.where(den > 1e-6, num / np.maximum(den, 1e-6), z)
        notes.append(f"land-only (normalized) gaussian smoothing, sigma={sigma} cells")
    else:
        zs = z.copy()
    zs = np.where(land, zs, np.nan)

    # Water fill for contouring. Each water body is filled with a value just above the highest
    # contour level at or below its own surface (floor((level + 0.5) / interval) * interval + 5%; the
    # +0.5 m keeps a level that sits a hair above the surface, e.g. 150 m vs 149.99 m, off the shore), so
    # (a) no contour is traced across a water surface, even where a body has slightly different
    # hydro-flattened levels, and (b) levels above the surface wrap the shoreline once, instead of
    # stacking there. Hydro-flattened bodies use their own surface level; other water (sea, nodata)
    # uses the lowest value in its connected body, clipped at 0.
    fill = np.zeros(raw.shape)
    is_lake = ~np.isnan(lake_level)
    fill[is_lake] = np.floor((lake_level[is_lake] + 0.5) / interval) * interval + 0.05 * interval
    other = water & ~is_lake  # sea, nodata, unflattened water: per connected body, from its lowest value
    lab, n = ndi.label(other, structure=np.ones((3, 3)))
    for i in range(1, n + 1):
        m = lab == i
        vals = raw[m]
        vals = vals[~np.isnan(vals)]
        level = max(0.0, float(vals.min())) if vals.size else 0.0
        fill[m] = math.floor(level / interval) * interval + 0.05 * interval
    zs = np.where(land, zs, fill)
    return Surface(raw=raw, water=water, smooth=zs.astype(np.float64), lakes=lakes, notes=notes,
                   land_z=np.where(land, z, np.nan).astype(np.float32))
