from collections import defaultdict
from pathlib import Path

from tableauhyperapi import Connection, CreateMode, HyperProcess, Telemetry

path = Path(r"Data/EOS/EOS_ndvi_all_fields_wgs84.hyper")

with HyperProcess(Telemetry.DO_NOT_SEND_USAGE_DATA_TO_TABLEAU) as hyper:
    with Connection(hyper.endpoint, path, CreateMode.NONE) as conn:
        for field in [7, 11, 26]:
            rows = conn.execute_list_query(
                """
                SELECT lon, lat
                FROM "Extract"."Extract"
                WHERE field_id = """
                + str(field)
                + """
                GROUP BY lon, lat
                """
            )
            lons = [float(r[0]) for r in rows]
            lats = [float(r[1]) for r in rows]
            uniq_lon = sorted({round(x, 6) for x in lons})
            uniq_lat = sorted({round(y, 6) for y in lats})
            dlon = [uniq_lon[i + 1] - uniq_lon[i] for i in range(min(50, len(uniq_lon) - 1))]
            dlat = [uniq_lat[i + 1] - uniq_lat[i] for i in range(min(50, len(uniq_lat) - 1))]
            print(
                "field",
                field,
                "n",
                len(rows),
                "bbox",
                round(min(lons), 6),
                round(min(lats), 6),
                round(max(lons), 6),
                round(max(lats), 6),
            )
            if dlon:
                print("  dlon p50", sorted(dlon)[len(dlon) // 2], "min", min(dlon))
            if dlat:
                print("  dlat p50", sorted(dlat)[len(dlat) // 2], "min", min(dlat))
