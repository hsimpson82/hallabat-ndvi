"""Export Hallabat NDVI analysis into static JSON for the web map."""
from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

from shapely.geometry import LineString, Polygon, box, mapping
from shapely.ops import unary_union
from tableauhyperapi import Connection, CreateMode, HyperProcess, Telemetry

ROOT = Path(__file__).resolve().parents[1]
HYPER = ROOT / "Data" / "EOS" / "EOS_ndvi_all_fields_wgs84.hyper"
OUT = ROOT / "site" / "data"
DEFAULT_THRESH = 0.4
CELL = 0.0001
# Threshold steps available in the UI (inclusive)
THRESH_STEPS = [round(x / 100, 2) for x in range(10, 81, 5)]  # 0.10 .. 0.80


def season_of(month: int) -> str:
    return "Spring" if month < 6 else "Autumn"


def chaikin_ring(coords: list[tuple[float, float]], iterations: int = 3) -> list[tuple[float, float]]:
    """Corner-cutting smoother for a closed ring (lon, lat)."""
    pts = list(coords)
    if len(pts) >= 2 and pts[0] == pts[-1]:
        pts = pts[:-1]
    if len(pts) < 4:
        return coords
    for _ in range(iterations):
        nxt = []
        n = len(pts)
        for i in range(n):
            p = pts[i]
            q = pts[(i + 1) % n]
            nxt.append((0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]))
            nxt.append((0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]))
        pts = nxt
    pts.append(pts[0])
    return pts


def smooth_polygon(geom: Polygon) -> Polygon:
    # Morphological close with round joins removes pixel stair-steps (~25–35 m)
    close = CELL * 3.0
    geom = geom.buffer(close, join_style=1, resolution=8).buffer(
        -close, join_style=1, resolution=8
    )
    geom = geom.simplify(CELL * 1.6, preserve_topology=True)
    if geom.is_empty:
        return geom
    if geom.geom_type == "MultiPolygon":
        geom = max(geom.geoms, key=lambda g: g.area)
    if geom.geom_type != "Polygon":
        return geom

    exterior = chaikin_ring(list(geom.exterior.coords), iterations=3)
    holes = [chaikin_ring(list(r.coords), iterations=2) for r in geom.interiors]
    try:
        smoothed = Polygon(exterior, holes)
        if not smoothed.is_valid or smoothed.is_empty:
            return geom
        # Final light simplify so web GeoJSON stays small
        return smoothed.simplify(CELL * 0.8, preserve_topology=True)
    except Exception:
        return geom


def outline_from_points(points: list[tuple[float, float]]) -> dict:
    uniq = {(round(x, 6), round(y, 6)) for x, y in points}
    cells = [box(x - CELL / 2, y - CELL / 2, x + CELL / 2, y + CELL / 2) for x, y in uniq]
    geom = unary_union(cells).buffer(0)
    if geom.geom_type == "Polygon":
        geom = smooth_polygon(geom)
    elif geom.geom_type == "MultiPolygon":
        parts = [smooth_polygon(p) for p in geom.geoms if not p.is_empty]
        parts = [p for p in parts if not p.is_empty]
        if not parts:
            raise ValueError("Empty parcel geometry")
        geom = max(parts, key=lambda g: g.area) if len(parts) == 1 else unary_union(parts)
    if geom.is_empty:
        raise ValueError("Empty parcel geometry")
    return mapping(geom)


def pixel_key(lon: float, lat: float) -> str:
    return f"{lat:.6f},{lon:.6f}"


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    seasons_dir = OUT / "seasons"
    parcels_dir = OUT / "parcels"
    seasons_dir.mkdir(exist_ok=True)
    parcels_dir.mkdir(exist_ok=True)
    for folder in (seasons_dir, parcels_dir):
        for old in folder.glob("*.json"):
            try:
                old.unlink()
            except OSError:
                pass

    # field -> key -> (lon, lat)
    pixels: dict[int, dict[str, tuple[float, float]]] = defaultdict(dict)
    # (field, year, season, key) -> max ndvi
    ndvi_max: dict[tuple[int, int, str, str], float] = {}
    image_dates: dict[tuple[int, int, str], set[str]] = defaultdict(set)

    with HyperProcess(Telemetry.DO_NOT_SEND_USAGE_DATA_TO_TABLEAU) as hyper:
        with Connection(hyper.endpoint, HYPER, CreateMode.NONE) as conn:
            rows = conn.execute_query(
                """
                SELECT field_id, image_date, ndvi, lon, lat
                FROM "Extract"."Extract"
                """
            )
            with rows:
                for field_id, image_date, ndvi, lon, lat in rows:
                    field = int(field_id)
                    year = int(image_date.year)
                    season = season_of(int(image_date.month))
                    lon_f = float(lon)
                    lat_f = float(lat)
                    ndvi_f = float(ndvi)
                    key = pixel_key(lon_f, lat_f)
                    pixels[field][key] = (lon_f, lat_f)
                    image_dates[(field, year, season)].add(str(image_date))
                    slot = (field, year, season, key)
                    prev = ndvi_max.get(slot)
                    if prev is None or ndvi_f > prev:
                        ndvi_max[slot] = ndvi_f

    # Stable pixel order per parcel
    parcel_index: dict[int, list[str]] = {}
    for field, pts in pixels.items():
        keys = sorted(pts.keys(), key=lambda k: (pts[k][1], pts[k][0]))
        parcel_index[field] = keys
        coords = [[round(pts[k][0], 6), round(pts[k][1], 6)] for k in keys]
        (parcels_dir / f"{field}_pixels.json").write_text(
            json.dumps(
                {
                    "parcelId": field,
                    "count": len(coords),
                    "totalDonum": round(len(coords) / 10, 1),
                    "coords": coords,
                },
                separators=(",", ":"),
            ),
            encoding="utf-8",
        )

    years = sorted({y for (_, y, _, _) in ndvi_max})
    seasons = ["Spring", "Autumn"]
    fields = sorted(pixels)

    summary = []
    for field in fields:
        keys = parcel_index[field]
        key_pos = {k: i for i, k in enumerate(keys)}
        for year in years:
            for season in seasons:
                ndvi = [None] * len(keys)
                for k in keys:
                    v = ndvi_max.get((field, year, season, k))
                    if v is not None:
                        ndvi[key_pos[k]] = round(v, 3)

                # If this season has no imagery at all, leave nulls
                has_any = any(v is not None for v in ndvi)
                dates = sorted(image_dates.get((field, year, season), []))

                planted_by_thresh = {}
                for t in THRESH_STEPS:
                    if not has_any:
                        planted_by_thresh[f"{t:.2f}"] = 0.0
                    else:
                        n = sum(1 for v in ndvi if v is not None and v > t)
                        planted_by_thresh[f"{t:.2f}"] = round(n / 10, 1)

                default_donum = planted_by_thresh[f"{DEFAULT_THRESH:.2f}"]
                summary.append(
                    {
                        "parcelId": field,
                        "year": year,
                        "season": season,
                        "totalDonum": round(len(keys) / 10, 1),
                        "imageDates": dates,
                        "plantedDonum": default_donum,
                        "byThreshold": planted_by_thresh,
                    }
                )

                (seasons_dir / f"{field}_{year}_{season.lower()}.json").write_text(
                    json.dumps(
                        {
                            "parcelId": field,
                            "year": year,
                            "season": season,
                            "imageDates": dates,
                            "ndvi": ndvi,
                        },
                        separators=(",", ":"),
                    ),
                    encoding="utf-8",
                )

    summary.sort(key=lambda r: (r["parcelId"], r["year"], 0 if r["season"] == "Spring" else 1))

    timeline = []
    for year in years:
        spring = sum(
            r["plantedDonum"] for r in summary if r["year"] == year and r["season"] == "Spring"
        )
        autumn = sum(
            r["plantedDonum"] for r in summary if r["year"] == year and r["season"] == "Autumn"
        )
        by_thresh = {}
        for t in THRESH_STEPS:
            key = f"{t:.2f}"
            s = sum(
                r["byThreshold"][key]
                for r in summary
                if r["year"] == year and r["season"] == "Spring"
            )
            a = sum(
                r["byThreshold"][key]
                for r in summary
                if r["year"] == year and r["season"] == "Autumn"
            )
            by_thresh[key] = {"springDonum": round(s, 1), "autumnDonum": round(a, 1)}
        timeline.append(
            {
                "year": year,
                "springDonum": round(spring, 1),
                "autumnDonum": round(autumn, 1),
                "totalDonum": round(spring + autumn, 1),
                "byThreshold": by_thresh,
            }
        )

    # Parcel outlines
    parcel_features = []
    parcel_meta = []
    centers = []
    bboxes = []
    for field in fields:
        pts = list(pixels[field].values())
        lons = [p[0] for p in pts]
        lats = [p[1] for p in pts]
        geometry = outline_from_points(pts)
        bbox = [min(lons), min(lats), max(lons), max(lats)]
        centroid = [sum(lons) / len(lons), sum(lats) / len(lats)]
        total_donum = round(len(pts) / 10, 1)
        # Peak planted season at the default NDVI threshold
        field_rows = [r for r in summary if r["parcelId"] == field]
        peak = max(field_rows, key=lambda r: r["plantedDonum"]) if field_rows else None
        peak_donum = peak["plantedDonum"] if peak else 0.0
        peak_year = peak["year"] if peak else None
        peak_season = peak["season"] if peak else None

        parcel_features.append(
            {
                "type": "Feature",
                "properties": {
                    "id": field,
                    "name": f"Parcel {field}",
                    "totalDonum": total_donum,
                    "totalPixels": len(pts),
                    "maxPlantedDonum": peak_donum,
                    "maxPlantedYear": peak_year,
                    "maxPlantedSeason": peak_season,
                },
                "geometry": geometry,
            }
        )
        parcel_meta.append(
            {
                "id": field,
                "name": f"Parcel {field}",
                "totalDonum": total_donum,
                "maxPlantedDonum": peak_donum,
                "maxPlantedYear": peak_year,
                "maxPlantedSeason": peak_season,
            }
        )
        centers.append(centroid)
        bboxes.append(bbox)
        print(
            f"Parcel {field}: {geometry['type']} / {len(pts)} pixels / "
            f"max {peak_donum} donum ({peak_season} {peak_year})"
        )

    meta = {
        "title": "Hallabat NDVI Planted Area",
        "region": "Hallabat, Jordan",
        "threshold": DEFAULT_THRESH,
        "thresholdMin": THRESH_STEPS[0],
        "thresholdMax": THRESH_STEPS[-1],
        "thresholdStep": 0.05,
        "thresholdOptions": THRESH_STEPS,
        "areaUnit": "donum",
        "areaNote": "1 donum ≈ 10 NDVI pixels. Planted when NDVI > threshold.",
        "seasonRule": "Spring = Jan–May, Autumn = Jun–Dec (from image month).",
        "boundaryNote": "Parcel outlines follow the NDVI pixel footprint (dissolved ~10 m cells).",
        "years": years,
        "seasons": seasons,
        "parcels": parcel_meta,
        "center": [
            sum(c[0] for c in centers) / len(centers),
            sum(c[1] for c in centers) / len(centers),
        ],
        "defaultBounds": [
            min(b[0] for b in bboxes),
            min(b[1] for b in bboxes),
            max(b[2] for b in bboxes),
            max(b[3] for b in bboxes),
        ],
        "source": "EOS NDVI extract (EOS_ndvi_all_fields_wgs84)",
    }

    (OUT / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    (OUT / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    (OUT / "timeline.json").write_text(json.dumps(timeline, indent=2), encoding="utf-8")
    (OUT / "parcels.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "features": parcel_features}, indent=2),
        encoding="utf-8",
    )

    season_files = list(seasons_dir.glob("*.json"))
    pixel_files = list(parcels_dir.glob("*.json"))
    total = sum(f.stat().st_size for f in season_files + pixel_files)
    print(f"Wrote {len(summary)} summary rows, {len(timeline)} timeline years")
    print(f"Wrote {len(pixel_files)} pixel grids + {len(season_files)} season NDVI files ({total/1024:.0f} KB)")
    print(f"Threshold options: {THRESH_STEPS[0]} .. {THRESH_STEPS[-1]}")


if __name__ == "__main__":
    main()
