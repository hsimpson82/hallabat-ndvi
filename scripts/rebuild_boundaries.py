"""Rebuild only parcel outlines (faster than full data export)."""
from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

from tableauhyperapi import Connection, CreateMode, HyperProcess, Telemetry

import build_site_data as b

ROOT = Path(__file__).resolve().parents[1]
HYPER = ROOT / "Data" / "EOS" / "EOS_ndvi_all_fields_wgs84.hyper"
OUT = ROOT / "site" / "data"


def main() -> None:
    pixels: dict[int, dict[str, tuple[float, float]]] = defaultdict(dict)
    with HyperProcess(Telemetry.DO_NOT_SEND_USAGE_DATA_TO_TABLEAU) as hyper:
        with Connection(hyper.endpoint, HYPER, CreateMode.NONE) as conn:
            rows = conn.execute_query(
                'SELECT field_id, lon, lat FROM "Extract"."Extract"'
            )
            with rows:
                for field_id, lon, lat in rows:
                    field = int(field_id)
                    lon_f = float(lon)
                    lat_f = float(lat)
                    pixels[field][b.pixel_key(lon_f, lat_f)] = (lon_f, lat_f)

    features = []
    for field in sorted(pixels):
        pts = list(pixels[field].values())
        geometry = b.outline_from_points(pts)
        n = len(pts)
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "id": field,
                    "name": f"Parcel {field}",
                    "totalDonum": round(n / 10, 1),
                    "totalPixels": n,
                },
                "geometry": geometry,
            }
        )
        ring = geometry["coordinates"][0] if geometry["type"] == "Polygon" else []
        print(f"Parcel {field}: {geometry['type']} / {n} px / {len(ring)} ring pts")

    path = OUT / "parcels.geojson"
    path.write_text(
        json.dumps({"type": "FeatureCollection", "features": features}, indent=2),
        encoding="utf-8",
    )
    print(f"Wrote {path}")


if __name__ == "__main__":
    main()
