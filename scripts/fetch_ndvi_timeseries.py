"""
Fetch Sentinel-2 L2A NDVI stacks for Hallabat / Abdalla / Hamza (last ~10 years).

True daily 10 m NDVI is not available (Sentinel-2 revisit ~5 days with 2 sats).
This script downloads every usable low-cloud scene and writes:
  - colored PNG overlays for the web scrubber
  - float16 NDVI arrays for analysis
  - scene index with stats / planted estimates

Usage examples:
  python scripts/fetch_ndvi_timeseries.py --farm hamza --year 2024
  python scripts/fetch_ndvi_timeseries.py --farm all
  python scripts/fetch_ndvi_timeseries.py --farm all --max-cloud 40
"""
from __future__ import annotations

import argparse
import gzip
import io
import json
import math
import sys
import time
from collections import defaultdict
from datetime import date
from pathlib import Path

import numpy as np
import planetary_computer
import pystac_client
import rasterio
from PIL import Image
from rasterio.enums import Resampling
from rasterio.warp import transform_bounds
from rasterio.windows import from_bounds
from rasterio import features as rio_features
from shapely.geometry import mapping, shape
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parents[1]
FARMS_DIR = ROOT / "site" / "data" / "farms"
START = "2016-01-01"
END = date.today().isoformat()


def ndvi_to_rgba(ndvi: np.ndarray) -> np.ndarray:
    """Map NDVI [-0.2..1] to a green-brown RGBA uint8 image; NaN → transparent."""
    h, w = ndvi.shape
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    valid = np.isfinite(ndvi)
    if not valid.any():
        return rgba
    t = np.clip((ndvi - (-0.1)) / 1.1, 0, 1)
    # brown → yellow → green
    r = np.zeros_like(t)
    g = np.zeros_like(t)
    b = np.zeros_like(t)
    # 0..0.4 brown-yellow, 0.4..1 green
    low = t < 0.4
    high = ~low
    r[low] = 196 + (t[low] / 0.4) * (196 - 196)  # keep wheat-ish
    g[low] = 140 + (t[low] / 0.4) * (60)
    b[low] = 60
    r[high] = 196 - ((t[high] - 0.4) / 0.6) * 160
    g[high] = 160 + ((t[high] - 0.4) / 0.6) * 40
    b[high] = 40 + ((t[high] - 0.4) / 0.6) * 20
    r = np.nan_to_num(r, nan=0.0)
    g = np.nan_to_num(g, nan=0.0)
    b = np.nan_to_num(b, nan=0.0)
    rgba[..., 0] = np.where(valid, np.clip(r, 0, 255).astype(np.uint8), 0)
    rgba[..., 1] = np.where(valid, np.clip(g, 0, 255).astype(np.uint8), 0)
    rgba[..., 2] = np.where(valid, np.clip(b, 0, 255).astype(np.uint8), 0)
    rgba[..., 3] = np.where(valid, 210, 0).astype(np.uint8)
    # stronger green for high NDVI
    strong = valid & (ndvi > 0.4)
    rgba[strong, 0] = (40 + (1 - np.clip((ndvi[strong] - 0.4) / 0.6, 0, 1)) * 120).astype(np.uint8)
    rgba[strong, 1] = (120 + np.clip((ndvi[strong] - 0.4) / 0.6, 0, 1) * 100).astype(np.uint8)
    rgba[strong, 2] = (30 + np.clip((ndvi[strong] - 0.4) / 0.6, 0, 1) * 20).astype(np.uint8)
    return rgba


def open_catalog():
    return pystac_client.Client.open(
        "https://planetarycomputer.microsoft.com/api/stac/v1",
        modifier=planetary_computer.sign_inplace,
    )


def reflectance(arr: np.ndarray, baseline: float) -> np.ndarray:
    """Convert S2 L2A DN to reflectance; baseline >= 4.0 uses +1000 offset."""
    offset = 1000.0 if baseline >= 4.0 else 0.0
    out = (arr.astype(np.float32) - offset) / 10000.0
    out = np.where(arr > 0, out, np.nan)
    return out


def read_band_window(href: str, bbox_wgs84: list[float], out_shape: tuple[int, int] | None = None):
    """Read a window. bbox_wgs84 is [west, south, east, north] in EPSG:4326."""
    with rasterio.open(href) as src:
        left, bottom, right, top = transform_bounds("EPSG:4326", src.crs, *bbox_wgs84, densify_pts=21)
        window = from_bounds(left, bottom, right, top, transform=src.transform)
        window = window.round_lengths().round_offsets()
        if window.width <= 0 or window.height <= 0:
            raise ValueError(f"Empty window for bbox {bbox_wgs84} in {src.crs}")
        if out_shape is None:
            data = src.read(1, window=window, boundless=True, fill_value=0)
            transform = src.window_transform(window)
        else:
            data = src.read(
                1,
                window=window,
                out_shape=out_shape,
                resampling=Resampling.bilinear,
                boundless=True,
                fill_value=0,
            )
            transform = src.window_transform(window)
            scale_x = window.width / out_shape[1]
            scale_y = window.height / out_shape[0]
            transform = transform * transform.scale(scale_x, scale_y)
        return data, transform, src.crs


def scene_ndvi(item, bbox: list[float], target_res_m: float = 10.0):
    props = item.properties
    baseline = float(props.get("s2:processing_baseline", "0") or 0)
    # Ensure signed
    item = planetary_computer.sign(item)
    b04 = item.assets["B04"].href
    b08 = item.assets["B08"].href
    scl_href = item.assets["SCL"].href if "SCL" in item.assets else None

    # Determine output size from bbox in degrees (~10 m)
    # at lat ~32, 1 deg lat ~111km, 1 deg lon ~94km
    lat_c = (bbox[1] + bbox[3]) / 2
    m_per_deg_lat = 111_320.0
    m_per_deg_lon = 111_320.0 * math.cos(math.radians(lat_c))
    width_m = (bbox[2] - bbox[0]) * m_per_deg_lon
    height_m = (bbox[3] - bbox[1]) * m_per_deg_lat
    out_w = max(8, int(math.ceil(width_m / target_res_m)))
    out_h = max(8, int(math.ceil(height_m / target_res_m)))
    out_shape = (out_h, out_w)

    red_dn, transform, crs = read_band_window(b04, bbox, out_shape)
    nir_dn, _, _ = read_band_window(b08, bbox, out_shape)
    red = reflectance(red_dn, baseline)
    nir = reflectance(nir_dn, baseline)
    ndvi = (nir - red) / (nir + red + 1e-6)
    ndvi = np.where(np.isfinite(ndvi), ndvi, np.nan)
    ndvi = np.clip(ndvi, -1, 1)

    clear_frac = 1.0
    if scl_href:
        scl, _, _ = read_band_window(scl_href, bbox, out_shape)
        # SCL: 4=vegetation, 5=not vegetated, 6=water, 7=unclassified; mask clouds/shadows/snow
        # bad: 0 nodata, 1 saturated, 2 dark, 3 cloud shadow, 8 cloud med, 9 cloud high, 10 cirrus, 11 snow
        bad = np.isin(scl, [0, 1, 2, 3, 8, 9, 10, 11])
        ndvi = np.where(bad, np.nan, ndvi)
        clear_frac = float((~bad).mean()) if bad.size else 0.0

    return ndvi, transform, crs, clear_frac


def parcel_mask(farm_dir: Path, out_shape: tuple[int, int], bbox: list[float]) -> np.ndarray:
    """Boolean mask of pixels inside parcel polygons (row 0 = north)."""
    parcels = json.loads((farm_dir / "parcels.geojson").read_text(encoding="utf-8"))
    geoms = [shape(f["geometry"]) for f in parcels["features"]]
    union = unary_union(geoms)
    # Affine for WGS84 grid matching our out_shape over bbox
    h, w = out_shape
    west, south, east, north = bbox
    transform = rasterio.transform.from_bounds(west, south, east, north, w, h)
    mask = rio_features.geometry_mask(
        [mapping(union)],
        out_shape=out_shape,
        transform=transform,
        invert=True,  # True inside polygons
    )
    return mask


def planted_stats(ndvi: np.ndarray, mask: np.ndarray | None = None, threshold: float = 0.4) -> dict:
    if mask is not None:
        ndvi = np.where(mask, ndvi, np.nan)
    valid = np.isfinite(ndvi)
    n_valid = int(valid.sum())
    if n_valid == 0:
        return {
            "validPixels": 0,
            "plantedPixels": 0,
            "plantedDonum": 0.0,
            "meanNdvi": None,
            "maxNdvi": None,
        }
    planted = valid & (ndvi > threshold)
    return {
        "validPixels": n_valid,
        "plantedPixels": int(planted.sum()),
        # 10 m pixel = 100 m2 = 0.1 donum
        "plantedDonum": round(float(planted.sum()) * 0.1, 2),
        "meanNdvi": round(float(np.nanmean(ndvi)), 4),
        "maxNdvi": round(float(np.nanmax(ndvi)), 4),
    }


def collect_items(catalog, bbox, datetime_range: str, max_cloud: float):
    search = catalog.search(
        collections=["sentinel-2-l2a"],
        bbox=bbox,
        datetime=datetime_range,
        query={"eo:cloud_cover": {"lt": max_cloud}},
    )
    by_date = {}
    for item in search.items():
        d = item.datetime.date().isoformat()
        cloud = float(item.properties.get("eo:cloud_cover", 100))
        prev = by_date.get(d)
        if prev is None or cloud < float(prev.properties.get("eo:cloud_cover", 100)):
            by_date[d] = item
    return [by_date[k] for k in sorted(by_date)]


def process_farm(
    farm_id: str,
    years: list[int] | None,
    max_cloud: float,
    min_clear: float,
    limit: int | None,
) -> None:
    farm_dir = FARMS_DIR / farm_id
    meta = json.loads((farm_dir / "meta.json").read_text(encoding="utf-8"))
    bbox = meta["bbox"]
    ndvi_dir = farm_dir / "ndvi"
    scenes_dir = ndvi_dir / "arrays"
    preview_dir = ndvi_dir / "previews"
    scenes_dir.mkdir(parents=True, exist_ok=True)
    preview_dir.mkdir(parents=True, exist_ok=True)

    catalog = open_catalog()
    if years:
        date_ranges = [f"{y}-01-01/{y}-12-31" for y in years]
    else:
        date_ranges = [f"{START}/{END}"]

    items = []
    for dr in date_ranges:
        print(f"[{farm_id}] searching {dr} …", flush=True)
        found = collect_items(catalog, bbox, dr, max_cloud)
        print(f"[{farm_id}] {len(found)} unique dates", flush=True)
        items.extend(found)

    # dedupe across year chunks
    by_date = {it.datetime.date().isoformat(): it for it in items}
    items = [by_date[k] for k in sorted(by_date)]
    if limit:
        items = items[:limit]

    index_path = ndvi_dir / "index.json"
    existing = []
    if index_path.exists():
        existing = json.loads(index_path.read_text(encoding="utf-8")).get("scenes", [])
    have = {s["date"] for s in existing}
    scenes = list(existing)
    grid_info = None

    print(f"[{farm_id}] processing {len(items)} scenes ({len(have)} already saved)", flush=True)
    for i, item in enumerate(items, 1):
        d = item.datetime.date().isoformat()
        if d in have:
            continue
        t0 = time.time()
        try:
            ndvi, transform, crs, clear_frac = scene_ndvi(item, bbox)
        except Exception as exc:
            print(f"  ! {d} failed: {exc}", flush=True)
            continue
        if clear_frac < min_clear:
            print(f"  - {d} skip clear={clear_frac:.2f}", flush=True)
            continue

        mask = parcel_mask(farm_dir, ndvi.shape, bbox)
        # For display, keep context outside parcels faintly; stats use mask
        stats = planted_stats(ndvi, mask=mask)
        display = ndvi.copy()
        display = np.where(mask, display, np.nan)

        # Per-parcel averages for the NDVI chart (separate file so UI can filter)
        parcels_geo = json.loads((farm_dir / "parcels.geojson").read_text(encoding="utf-8"))
        per_parcel_path = ndvi_dir / "per_parcel.json"
        per_parcel = {}
        if per_parcel_path.exists():
            try:
                per_parcel = json.loads(per_parcel_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                per_parcel = {}
        day_stats = {}
        h, w = ndvi.shape
        west, south, east, north = bbox
        transform_wgs = rasterio.transform.from_bounds(west, south, east, north, w, h)
        for feat in parcels_geo["features"]:
            pid = str(feat["properties"]["id"])
            pmask = rio_features.geometry_mask(
                [mapping(shape(feat["geometry"]))],
                out_shape=ndvi.shape,
                transform=transform_wgs,
                invert=True,
            )
            vals = ndvi[pmask & np.isfinite(ndvi)]
            if vals.size == 0:
                day_stats[pid] = {"meanNdvi": None, "validPixels": 0}
            else:
                day_stats[pid] = {
                    "meanNdvi": round(float(np.mean(vals)), 4),
                    "validPixels": int(vals.size),
                    "maxNdvi": round(float(np.max(vals)), 4),
                }
        per_parcel[d] = day_stats
        per_parcel_path.write_text(json.dumps(per_parcel, separators=(",", ":")), encoding="utf-8")

        # save array (full bbox NDVI; mask applied in stats / UI can re-mask)
        arr_path = scenes_dir / f"{d}.npy.gz"
        with gzip.open(arr_path, "wb") as f:
            np.save(f, ndvi.astype(np.float16))

        # save preview PNG (parcel-only)
        rgba = ndvi_to_rgba(display)
        img = Image.fromarray(rgba, mode="RGBA")
        # flip for north-up display if needed — rasterio is north-up already
        png_path = preview_dir / f"{d}.png"
        img.save(png_path)

        if grid_info is None:
            grid_info = {
                "width": w,
                "height": h,
                "bbox": bbox,
                "crs": "EPSG:4326",
                "pixelSizeM": 10,
                "transform": [transform.a, transform.b, transform.c, transform.d, transform.e, transform.f],
            }
            (ndvi_dir / "grid.json").write_text(json.dumps(grid_info, indent=2), encoding="utf-8")

        scenes.append(
            {
                "date": d,
                "datetime": item.datetime.isoformat(),
                "cloudCover": round(float(item.properties.get("eo:cloud_cover", 0)), 2),
                "clearFraction": round(clear_frac, 3),
                "itemId": item.id,
                "preview": f"previews/{d}.png",
                "array": f"arrays/{d}.npy.gz",
                **stats,
            }
        )
        have.add(d)
        # write index incrementally
        scenes.sort(key=lambda s: s["date"])
        payload = {
            "farmId": farm_id,
            "source": "sentinel-2-l2a (Planetary Computer)",
            "note": "Not true daily — every usable Sentinel-2 scene (~5-day revisit).",
            "bbox": bbox,
            "thresholdDefault": 0.4,
            "sceneCount": len(scenes),
            "scenes": scenes,
        }
        index_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        dt = time.time() - t0
        print(
            f"  [{i}/{len(items)}] {d} clear={clear_frac:.2f} "
            f"planted={stats['plantedDonum']} donum meanNDVI={stats['meanNdvi']} ({dt:.1f}s)",
            flush=True,
        )

    print(f"[{farm_id}] done — {len(scenes)} scenes in {index_path}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--farm", default="all", help="hallabat|abdalla|hamza|all")
    parser.add_argument("--year", type=int, nargs="*", help="Optional year filter(s)")
    parser.add_argument("--max-cloud", type=float, default=50.0)
    parser.add_argument("--min-clear", type=float, default=0.55, help="Min AOI clear fraction")
    parser.add_argument("--limit", type=int, default=None, help="Max scenes (debug)")
    args = parser.parse_args()

    farms = ["hallabat", "abdalla", "hamza"] if args.farm == "all" else [args.farm]
    for farm_id in farms:
        if not (FARMS_DIR / farm_id / "meta.json").exists():
            print(f"Missing farm geometry for {farm_id}. Run build_farm_geometries.py first.")
            sys.exit(1)
        process_farm(farm_id, args.year, args.max_cloud, args.min_clear, args.limit)


if __name__ == "__main__":
    main()
