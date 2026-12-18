"""Compute per-parcel mean NDVI for existing scene arrays (safe while fetch runs)."""
from __future__ import annotations

import argparse
import gzip
import json
from pathlib import Path

import numpy as np
import rasterio
from rasterio import features as rio_features
from shapely.geometry import mapping, shape
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parents[1]
FARMS = ROOT / "site" / "data" / "farms"


def load_array(path: Path) -> np.ndarray:
    with gzip.open(path, "rb") as f:
        return np.load(f)


def parcel_masks(farm_dir: Path, out_shape: tuple[int, int], bbox: list[float]) -> dict[str, np.ndarray]:
    parcels = json.loads((farm_dir / "parcels.geojson").read_text(encoding="utf-8"))
    h, w = out_shape
    west, south, east, north = bbox
    transform = rasterio.transform.from_bounds(west, south, east, north, w, h)
    masks = {}
    for feat in parcels["features"]:
        pid = str(feat["properties"]["id"])
        geom = shape(feat["geometry"])
        masks[pid] = rio_features.geometry_mask(
            [mapping(geom)],
            out_shape=out_shape,
            transform=transform,
            invert=True,
        )
    return masks


def process_farm(farm_id: str) -> None:
    farm_dir = FARMS / farm_id
    ndvi_dir = farm_dir / "ndvi"
    index_path = ndvi_dir / "index.json"
    arrays_dir = ndvi_dir / "arrays"
    out_path = ndvi_dir / "per_parcel.json"
    if not index_path.exists():
        print(f"[{farm_id}] no index yet")
        return

    index = json.loads(index_path.read_text(encoding="utf-8"))
    bbox = index["bbox"]
    existing = {}
    if out_path.exists():
        existing = json.loads(out_path.read_text(encoding="utf-8"))

    masks = None
    updated = 0
    for scene in index.get("scenes", []):
        d = scene["date"]
        if d in existing:
            continue
        arr_path = arrays_dir / f"{d}.npy.gz"
        if not arr_path.exists():
            continue
        ndvi = load_array(arr_path).astype(np.float32)
        if masks is None:
            masks = parcel_masks(farm_dir, ndvi.shape, bbox)
        entry = {}
        for pid, mask in masks.items():
            vals = ndvi[mask & np.isfinite(ndvi)]
            if vals.size == 0:
                entry[pid] = {"meanNdvi": None, "validPixels": 0}
            else:
                entry[pid] = {
                    "meanNdvi": round(float(np.mean(vals)), 4),
                    "validPixels": int(vals.size),
                    "maxNdvi": round(float(np.max(vals)), 4),
                }
        existing[d] = entry
        updated += 1
        if updated % 25 == 0:
            out_path.write_text(json.dumps(existing, separators=(",", ":")), encoding="utf-8")
            print(f"[{farm_id}] {updated} new dates…", flush=True)

    out_path.write_text(json.dumps(existing, indent=2), encoding="utf-8")
    print(f"[{farm_id}] wrote {len(existing)} dates → {out_path}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--farm", default="all")
    args = parser.parse_args()
    farms = ["hallabat", "abdalla", "hamza"] if args.farm == "all" else [args.farm]
    for farm in farms:
        process_farm(farm)


if __name__ == "__main__":
    main()
