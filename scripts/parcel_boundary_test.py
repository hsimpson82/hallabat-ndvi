"""Test concave parcel outlines from NDVI pixel occupancy."""
from collections import defaultdict
from pathlib import Path

from shapely import affinity
from shapely.geometry import MultiPoint, Point, box
from shapely.ops import unary_union
from tableauhyperapi import Connection, CreateMode, HyperProcess, Telemetry

HYPER = Path(r"Data/EOS/EOS_ndvi_all_fields_wgs84.hyper")


def cell_size(points):
    # Use nearest-neighbor spacing percentiles in projected-ish degrees
    xs = sorted({round(p[0], 5) for p in points})
    ys = sorted({round(p[1], 5) for p in points})
    dx = sorted(xs[i + 1] - xs[i] for i in range(len(xs) - 1) if xs[i + 1] - xs[i] > 1e-5)
    dy = sorted(ys[i + 1] - ys[i] for i in range(len(ys) - 1) if ys[i + 1] - ys[i] > 1e-5)
    # Sentinel-ish fallback ~10m
    fallback = 0.0001
    sx = dx[len(dx) // 5] if dx else fallback  # lower percentile avoids tiny noise
    sy = dy[len(dy) // 5] if dy else fallback
    return max(sx, fallback), max(sy, fallback)


with HyperProcess(Telemetry.DO_NOT_SEND_USAGE_DATA_TO_TABLEAU) as hyper:
    with Connection(hyper.endpoint, HYPER, CreateMode.NONE) as conn:
        for field in [7, 11, 26]:
            rows = conn.execute_list_query(
                'SELECT lon, lat FROM "Extract"."Extract" WHERE field_id = '
                + str(field)
                + " GROUP BY lon, lat"
            )
            pts = [(float(r[0]), float(r[1])) for r in rows]
            sx, sy = cell_size(pts)
            print("field", field, "n", len(pts), "cell", sx, sy)
            cells = [box(x - sx / 2, y - sy / 2, x + sx / 2, y + sy / 2) for x, y in pts]
            geom = unary_union(cells).buffer(0)
            # lightly close pinholes then simplify
            geom = geom.buffer(sx * 0.6).buffer(-sx * 0.6).simplify(sx * 0.35)
            if geom.geom_type == "Polygon":
                geoms = [geom]
            else:
                geoms = list(geom.geoms)
            print(
                "  parts",
                len(geoms),
                "areas_deg2",
                [round(g.area, 8) for g in geoms],
                "exterior_pts",
                [len(g.exterior.coords) for g in geoms],
            )
