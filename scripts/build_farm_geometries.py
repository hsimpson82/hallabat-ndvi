"""Convert Abdalla/Hamza KML/KMZ parcels + Hallabat outlines into site GeoJSON."""
from __future__ import annotations

import json
import re
import zipfile
from pathlib import Path

from shapely.geometry import Polygon, mapping, shape
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "site" / "data" / "farms"


def read_kml_text(path: Path) -> str:
    if path.suffix.lower() == ".kml":
        return path.read_text(encoding="utf-8")
    with zipfile.ZipFile(path) as z:
        name = next(n for n in z.namelist() if n.endswith(".kml"))
        return z.read(name).decode("utf-8")


def parse_parcel(path: Path) -> dict:
    text = read_kml_text(path)
    dls = re.search(r'name="DLS_KEY".*?<value>(.*?)</value>', text, re.S)
    parcel_id = re.search(r'name="PARCEL_ID".*?<value>(.*?)</value>', text, re.S)
    area = re.search(r'name="area".*?<value>(.*?)</value>', text, re.S)
    coords_raw = re.search(r"<coordinates>(.*?)</coordinates>", text, re.S).group(1)
    pts = []
    for c in coords_raw.strip().split():
        lon, lat, *_ = c.split(",")
        pts.append((float(lon), float(lat)))
    poly = Polygon(pts)
    if not poly.is_valid:
        poly = poly.buffer(0)
    area_m2 = float(area.group(1)) if area else poly.area  # fallback useless in deg
    return {
        "id": (dls.group(1) if dls else path.stem),
        "parcelId": (parcel_id.group(1).lstrip("0") or "0") if parcel_id else path.stem,
        "areaM2": area_m2,
        "areaDonum": round(area_m2 / 1000, 2),
        "geometry": mapping(poly),
        "bbox": list(poly.bounds),
        "centroid": [poly.centroid.x, poly.centroid.y],
    }


def write_farm(farm_id: str, name: str, owner: str, crop: str, features: list[dict]) -> None:
    farm_dir = OUT / farm_id
    farm_dir.mkdir(parents=True, exist_ok=True)
    geoms = [shape(f["geometry"]) for f in features]
    union = unary_union(geoms)
    bbox = list(union.bounds)
    # pad bbox slightly for satellite windows (~40 m)
    pad = 0.0004
    padded = [bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad]
    total_m2 = sum(f["areaM2"] for f in features)
    meta = {
        "id": farm_id,
        "name": name,
        "owner": owner,
        "crop": crop,
        "parcelCount": len(features),
        "totalAreaM2": round(total_m2, 1),
        "totalDonum": round(total_m2 / 1000, 2),
        "bbox": padded,
        "center": [union.centroid.x, union.centroid.y],
    }
    geojson = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {
                    "id": f["id"],
                    "parcelId": f["parcelId"],
                    "areaM2": f["areaM2"],
                    "areaDonum": f["areaDonum"],
                    "farmId": farm_id,
                    "farmName": name,
                },
                "geometry": f["geometry"],
            }
            for f in features
        ],
    }
    (farm_dir / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    (farm_dir / "parcels.geojson").write_text(json.dumps(geojson, indent=2), encoding="utf-8")
    print(f"{farm_id}: {len(features)} parcels, {meta['totalDonum']} donum, bbox={padded}")


def hallabat_from_existing() -> None:
    parcels_path = ROOT / "site" / "data" / "parcels.geojson"
    meta_path = ROOT / "site" / "data" / "meta.json"
    parcels = json.loads(parcels_path.read_text(encoding="utf-8"))
    site_meta = json.loads(meta_path.read_text(encoding="utf-8"))
    features = []
    for feat in parcels["features"]:
        geom = shape(feat["geometry"])
        # Prefer known totalDonum (pixel-based); convert ~donum*1000 for m2 approx
        donum = float(feat["properties"].get("totalDonum") or 0)
        features.append(
            {
                "id": str(feat["properties"]["id"]),
                "parcelId": str(feat["properties"]["id"]),
                "areaM2": round(donum * 1000, 1),
                "areaDonum": donum,
                "geometry": mapping(geom),
                "bbox": list(geom.bounds),
                "centroid": [geom.centroid.x, geom.centroid.y],
            }
        )
    write_farm(
        "hallabat",
        "Hallabat",
        "Hallabat fields",
        "cultivated",
        features,
    )
    # keep site defaultBounds alignment
    _ = site_meta


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    abdalla = [parse_parcel(p) for p in sorted((ROOT / "Abdalla").glob("*")) if p.suffix.lower() in {".kml", ".kmz"}]
    hamza = [parse_parcel(p) for p in sorted((ROOT / "Hamza").glob("*")) if p.suffix.lower() in {".kml", ".kmz"}]
    write_farm("abdalla", "Abdalla Olive Farm", "Abdalla (cousin)", "olive", abdalla)
    write_farm("hamza", "Hamza Farm", "Hamza (friend)", "olive", hamza)
    hallabat_from_existing()
    index = {
        "farms": [
            json.loads((OUT / fid / "meta.json").read_text(encoding="utf-8"))
            for fid in ("hallabat", "abdalla", "hamza")
        ],
        "note": "Sentinel-2 revisit is ~5 days (not true daily). Pipeline stores every usable clear scene.",
    }
    (OUT / "index.json").write_text(json.dumps(index, indent=2), encoding="utf-8")
    print("Wrote", OUT / "index.json")


if __name__ == "__main__":
    main()
