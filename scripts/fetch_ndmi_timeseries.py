"""
Fetch Sentinel-2 L2A NDMI stacks for farms that already have NDVI scene indexes.

NDMI = (NIR - SWIR) / (NIR + SWIR) using B08 + B11.
Reuses clear-scene dates / itemIds from each farm's ndvi/index.json so NDVI and
NDMI timelines stay aligned.

Usage:
  python scripts/fetch_ndmi_timeseries.py --farm all
  python scripts/fetch_ndmi_timeseries.py --farm abdalla
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import time
from pathlib import Path

import numpy as np
import planetary_computer
import pystac_client
import rasterio
from PIL import Image
from rasterio import features as rio_features
from rasterio.enums import Resampling
from rasterio.warp import transform_bounds
from rasterio.windows import from_bounds
from shapely.geometry import mapping, shape
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parents[1]
FARMS_DIR = ROOT / "site" / "data" / "farms"


def ndmi_to_rgba(ndmi: np.ndarray) -> np.ndarray:
    """Map NDMI [-0.4..0.6] dry brown → wet teal; NaN → transparent."""
    h, w = ndmi.shape
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    valid = np.isfinite(ndmi)
    if not valid.any():
        return rgba
    t = np.clip((ndmi - (-0.2)) / 0.8, 0, 1)
    r = np.zeros_like(t)
    g = np.zeros_like(t)
    b = np.zeros_like(t)
    # dry: wheat/brown → mid: olive → wet: teal
    low = t < 0.45
    high = ~low
    r[low] = 180 + (t[low] / 0.45) * (40 - 180)
    g[low] = 140 + (t[low] / 0.45) * (20)
    b[low] = 70 + (t[low] / 0.45) * (30)
    r[high] = 40 - ((t[high] - 0.45) / 0.55) * 20
    g[high] = 160 + ((t[high] - 0.45) / 0.55) * 40
    b[high] = 100 + ((t[high] - 0.45) / 0.55) * 90
    r = np.nan_to_num(r, nan=0.0)
    g = np.nan_to_num(g, nan=0.0)
    b = np.nan_to_num(b, nan=0.0)
    rgba[..., 0] = np.where(valid, np.clip(r, 0, 255).astype(np.uint8), 0)
    rgba[..., 1] = np.where(valid, np.clip(g, 0, 255).astype(np.uint8), 0)
    rgba[..., 2] = np.where(valid, np.clip(b, 0, 255).astype(np.uint8), 0)
    rgba[..., 3] = np.where(valid, 210, 0).astype(np.uint8)
    return rgba


def open_catalog():
    return pystac_client.Client.open(
        "https://planetarycomputer.microsoft.com/api/stac/v1",
        modifier=planetary_computer.sign_inplace,
    )


def reflectance(arr: np.ndarray, baseline: float) -> np.ndarray:
    offset = 1000.0 if baseline >= 4.0 else 0.0
    out = (arr.astype(np.float32) - offset) / 10000.0
    out = np.where(arr > 0, out, np.nan)
    return out


def read_band_window(href: str, bbox_wgs84: list[float], out_shape: tuple[int, int] | None = None):
    with rasterio.open(href) as src:
        left, bottom, right, top = transform_bounds(
            "EPSG:4326", src.crs, *bbox_wgs84, densify_pts=21
        )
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


def scene_ndmi(item, bbox: list[float], target_res_m: float = 10.0):
    props = item.properties
    baseline = float(props.get("s2:processing_baseline", "0") or 0)
    item = planetary_computer.sign(item)
    b08 = item.assets["B08"].href
    b11 = item.assets["B11"].href
    scl_href = item.assets["SCL"].href if "SCL" in item.assets else None

    lat_c = (bbox[1] + bbox[3]) / 2
    m_per_deg_lat = 111_320.0
    m_per_deg_lon = 111_320.0 * math.cos(math.radians(lat_c))
    width_m = (bbox[2] - bbox[0]) * m_per_deg_lon
    height_m = (bbox[3] - bbox[1]) * m_per_deg_lat
    out_w = max(8, int(math.ceil(width_m / target_res_m)))
    out_h = max(8, int(math.ceil(height_m / target_res_m)))
    out_shape = (out_h, out_w)

    nir_dn, transform, crs = read_band_window(b08, bbox, out_shape)
    swir_dn, _, _ = read_band_window(b11, bbox, out_shape)
    nir = reflectance(nir_dn, baseline)
    swir = reflectance(swir_dn, baseline)
    ndmi = (nir - swir) / (nir + swir + 1e-6)
    ndmi = np.where(np.isfinite(ndmi), ndmi, np.nan)
    ndmi = np.clip(ndmi, -1, 1)

    clear_frac = 1.0
    if scl_href:
        scl, _, _ = read_band_window(scl_href, bbox, out_shape)
        bad = np.isin(scl, [0, 1, 2, 3, 8, 9, 10, 11])
        ndmi = np.where(bad, np.nan, ndmi)
        clear_frac = float((~bad).mean()) if bad.size else 0.0

    return ndmi, transform, crs, clear_frac


def parcel_mask(farm_dir: Path, out_shape: tuple[int, int], bbox: list[float]) -> np.ndarray:
    parcels = json.loads((farm_dir / "parcels.geojson").read_text(encoding="utf-8"))
    geoms = [shape(f["geometry"]) for f in parcels["features"]]
    union = unary_union(geoms)
    h, w = out_shape
    west, south, east, north = bbox
    transform = rasterio.transform.from_bounds(west, south, east, north, w, h)
    return rio_features.geometry_mask(
        [mapping(union)],
        out_shape=out_shape,
        transform=transform,
        invert=True,
    )


def moisture_stats(ndmi: np.ndarray, mask: np.ndarray | None = None) -> dict:
    if mask is not None:
        ndmi = np.where(mask, ndmi, np.nan)
    valid = np.isfinite(ndmi)
    n_valid = int(valid.sum())
    if n_valid == 0:
        return {
            "validPixels": 0,
            "meanNdmi": None,
            "maxNdmi": None,
            "minNdmi": None,
        }
    return {
        "validPixels": n_valid,
        "meanNdmi": round(float(np.nanmean(ndmi)), 4),
        "maxNdmi": round(float(np.nanmax(ndmi)), 4),
        "minNdmi": round(float(np.nanmin(ndmi)), 4),
    }


def get_item(catalog, item_id: str, bbox: list[float], date: str, retries: int = 5):
    """Resolve a STAC item by id, falling back to date+bbox search."""
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            try:
                collection = catalog.get_collection("sentinel-2-l2a")
                item = collection.get_item(item_id)
                if item is not None:
                    return item
            except Exception:
                pass
            search = catalog.search(
                collections=["sentinel-2-l2a"],
                bbox=bbox,
                datetime=f"{date}T00:00:00Z/{date}T23:59:59Z",
            )
            for item in search.items():
                if item.id == item_id:
                    return item
            # last resort: lowest cloud that day
            best = None
            best_cloud = 999.0
            search = catalog.search(
                collections=["sentinel-2-l2a"],
                bbox=bbox,
                datetime=f"{date}T00:00:00Z/{date}T23:59:59Z",
            )
            for item in search.items():
                cloud = float(item.properties.get("eo:cloud_cover", 100))
                if cloud < best_cloud:
                    best = item
                    best_cloud = cloud
            return best
        except Exception as exc:
            last_err = exc
            wait = min(60, 2 ** attempt)
            print(f"  ~ network retry {attempt + 1}/{retries} in {wait}s: {exc}", flush=True)
            time.sleep(wait)
            try:
                catalog = open_catalog()
            except Exception:
                pass
    if last_err:
        raise last_err
    return None


def process_farm(farm_id: str, limit: int | None) -> None:
    farm_dir = FARMS_DIR / farm_id
    ndvi_index_path = farm_dir / "ndvi" / "index.json"
    if not ndvi_index_path.exists():
        print(f"[{farm_id}] missing NDVI index — run fetch_ndvi_timeseries.py first")
        return

    ndvi_index = json.loads(ndvi_index_path.read_text(encoding="utf-8"))
    bbox = ndvi_index["bbox"]
    source_scenes = ndvi_index.get("scenes", [])
    if limit:
        source_scenes = source_scenes[:limit]

    ndmi_dir = farm_dir / "ndmi"
    arrays_dir = ndmi_dir / "arrays"
    preview_dir = ndmi_dir / "previews"
    arrays_dir.mkdir(parents=True, exist_ok=True)
    preview_dir.mkdir(parents=True, exist_ok=True)

    index_path = ndmi_dir / "index.json"
    existing = []
    if index_path.exists():
        existing = json.loads(index_path.read_text(encoding="utf-8")).get("scenes", [])
    have = {s["date"] for s in existing}
    scenes = list(existing)

    catalog = open_catalog()
    print(
        f"[{farm_id}] NDMI from {len(source_scenes)} NDVI scenes "
        f"({len(have)} already saved)",
        flush=True,
    )

    parcels_geo = json.loads((farm_dir / "parcels.geojson").read_text(encoding="utf-8"))
    grid_info = None

    for i, src in enumerate(source_scenes, 1):
        d = src["date"]
        if d in have:
            continue
        t0 = time.time()
        try:
            item = get_item(catalog, src.get("itemId", ""), bbox, d)
        except Exception as exc:
            print(f"  ! {d} item lookup failed: {exc}", flush=True)
            continue
        if item is None:
            print(f"  ! {d} item not found", flush=True)
            continue
        try:
            ndmi, transform, crs, clear_frac = scene_ndmi(item, bbox)
        except Exception as exc:
            print(f"  ! {d} failed: {exc}", flush=True)
            continue

        mask = parcel_mask(farm_dir, ndmi.shape, bbox)
        stats = moisture_stats(ndmi, mask=mask)
        display = np.where(mask, ndmi, np.nan)

        per_parcel_path = ndmi_dir / "per_parcel.json"
        per_parcel = {}
        if per_parcel_path.exists():
            try:
                per_parcel = json.loads(per_parcel_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                per_parcel = {}
        day_stats = {}
        h, w = ndmi.shape
        west, south, east, north = bbox
        transform_wgs = rasterio.transform.from_bounds(west, south, east, north, w, h)
        for feat in parcels_geo["features"]:
            pid = str(feat["properties"]["id"])
            pmask = rio_features.geometry_mask(
                [mapping(shape(feat["geometry"]))],
                out_shape=ndmi.shape,
                transform=transform_wgs,
                invert=True,
            )
            vals = ndmi[pmask & np.isfinite(ndmi)]
            if vals.size == 0:
                day_stats[pid] = {"meanNdmi": None, "validPixels": 0}
            else:
                day_stats[pid] = {
                    "meanNdmi": round(float(np.mean(vals)), 4),
                    "validPixels": int(vals.size),
                    "maxNdmi": round(float(np.max(vals)), 4),
                }
        per_parcel[d] = day_stats
        per_parcel_path.write_text(
            json.dumps(per_parcel, separators=(",", ":")), encoding="utf-8"
        )

        arr_path = arrays_dir / f"{d}.npy.gz"
        with gzip.open(arr_path, "wb") as f:
            np.save(f, ndmi.astype(np.float16))

        rgba = ndmi_to_rgba(display)
        Image.fromarray(rgba, mode="RGBA").save(preview_dir / f"{d}.png")

        if grid_info is None:
            grid_info = {
                "width": w,
                "height": h,
                "bbox": bbox,
                "crs": "EPSG:4326",
                "pixelSizeM": 10,
                "transform": [
                    transform.a,
                    transform.b,
                    transform.c,
                    transform.d,
                    transform.e,
                    transform.f,
                ],
            }
            (ndmi_dir / "grid.json").write_text(
                json.dumps(grid_info, indent=2), encoding="utf-8"
            )

        scenes.append(
            {
                "date": d,
                "datetime": src.get("datetime") or item.datetime.isoformat(),
                "cloudCover": src.get(
                    "cloudCover",
                    round(float(item.properties.get("eo:cloud_cover", 0)), 2),
                ),
                "clearFraction": round(
                    float(src.get("clearFraction", clear_frac)), 3
                ),
                "itemId": item.id,
                "preview": f"previews/{d}.png",
                "array": f"arrays/{d}.npy.gz",
                **stats,
            }
        )
        have.add(d)
        scenes.sort(key=lambda s: s["date"])
        payload = {
            "farmId": farm_id,
            "measure": "ndmi",
            "source": "sentinel-2-l2a (Planetary Computer)",
            "formula": "(B08 - B11) / (B08 + B11)",
            "note": "Aligned to NDVI clear-scene dates. Not true daily.",
            "bbox": bbox,
            "sceneCount": len(scenes),
            "scenes": scenes,
        }
        index_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        dt = time.time() - t0
        print(
            f"  [{i}/{len(source_scenes)}] {d} meanNDMI={stats['meanNdmi']} ({dt:.1f}s)",
            flush=True,
        )

    print(f"[{farm_id}] done — {len(scenes)} NDMI scenes in {index_path}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--farm", default="all", help="hallabat|abdalla|hamza|all")
    parser.add_argument("--limit", type=int, default=None, help="Max scenes (debug)")
    args = parser.parse_args()

    farms = ["hallabat", "abdalla", "hamza"] if args.farm == "all" else [args.farm]
    for farm_id in farms:
        if not (FARMS_DIR / farm_id / "meta.json").exists():
            print(f"Missing farm geometry for {farm_id}")
            sys.exit(1)
        process_farm(farm_id, args.limit)


if __name__ == "__main__":
    main()
