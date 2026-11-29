from tableauhyperapi import HyperProcess, Telemetry, Connection, CreateMode
from pathlib import Path

path = Path(r"Data/EOS/EOS_ndvi_all_fields_wgs84.hyper")

with HyperProcess(Telemetry.DO_NOT_SEND_USAGE_DATA_TO_TABLEAU) as hyper:
    with Connection(hyper.endpoint, path, CreateMode.NONE) as conn:
        uniq = conn.execute_list_query(
            """
            SELECT field_id, COUNT(*) FROM (
              SELECT field_id, lat, lon FROM "Extract"."Extract" GROUP BY 1,2,3
            ) t GROUP BY 1 ORDER BY 1
            """
        )
        print("unique pixels per field:", uniq)

        dates = conn.execute_list_query(
            """
            SELECT field_id,
                   EXTRACT(YEAR FROM image_date) AS y,
                   CASE WHEN EXTRACT(MONTH FROM image_date) < 6 THEN 'Spring' ELSE 'Autumn' END AS season,
                   COUNT(DISTINCT image_date) AS n_dates,
                   MIN(image_date), MAX(image_date)
            FROM "Extract"."Extract"
            GROUP BY 1,2,3
            ORDER BY 1,2,3
            """
        )
        print("dates per field/year/season:")
        for r in dates:
            print(r)

        # Typical Tableau approach for season planted area: use pixels with ndvi>0.4
        # COUNTD(pixel)/10 — but which image date? Often max NDVI or any planted in season.
        # Compare approaches for one season.
        sample = conn.execute_list_query(
            """
            SELECT field_id,
                   EXTRACT(YEAR FROM image_date) AS y,
                   CASE WHEN EXTRACT(MONTH FROM image_date) < 6 THEN 'Spring' ELSE 'Autumn' END AS season,
                   COUNT(DISTINCT CASE WHEN ndvi > 0.4 THEN CAST(lat AS text) || ',' || CAST(lon AS text) END) AS planted_any,
                   COUNT(DISTINCT CAST(lat AS text) || ',' || CAST(lon AS text)) AS total_px
            FROM "Extract"."Extract"
            GROUP BY 1,2,3
            ORDER BY 1,2,3
            """
        )
        print("planted_any (COUNTD if ever >0.4 in season) /10 donum:")
        for r in sample:
            print(r[0], int(r[1]), r[2], "planted_donum=", round(r[3]/10, 1), "total_donum=", round(r[4]/10, 1))
