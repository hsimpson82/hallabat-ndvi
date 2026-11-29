from pathlib import Path

from shapely.geometry import box
from shapely.ops import unary_union
from tableauhyperapi import Connection, CreateMode, HyperProcess, Telemetry

HYPER = Path(r"Data/EOS/EOS_ndvi_all_fields_wgs84.hyper")
CELL = 0.0001

with HyperProcess(Telemetry.DO_NOT_SEND_USAGE_DATA_TO_TABLEAU) as hyper:
    with Connection(hyper.endpoint, HYPER, CreateMode.NONE) as conn:
        geoms = {}
        for field in [7, 11, 26]:
            rows = conn.execute_list_query(
                'SELECT lon, lat FROM "Extract"."Extract" WHERE field_id = '
                + str(field)
                + " GROUP BY lon, lat"
            )
            cells = [
                box(float(x) - CELL / 2, float(y) - CELL / 2, float(x) + CELL / 2, float(y) + CELL / 2)
                for x, y in rows
            ]
            g = unary_union(cells).buffer(CELL * 0.6).buffer(-CELL * 0.6).simplify(CELL * 0.35)
            geoms[field] = g
            print(field, "bounds", g.bounds, "area", round(g.area, 8))

        for a in geoms:
            for b in geoms:
                if a >= b:
                    continue
                inter = geoms[a].intersection(geoms[b])
                print(
                    "overlap",
                    a,
                    b,
                    "area",
                    round(inter.area, 8),
                    "share_of",
                    a,
                    round(inter.area / geoms[a].area, 3) if geoms[a].area else 0,
                )
