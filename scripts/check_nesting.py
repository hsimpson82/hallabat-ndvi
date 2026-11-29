from pathlib import Path

from shapely.geometry import box, shape
from shapely.ops import unary_union
from tableauhyperapi import Connection, CreateMode, HyperProcess, Telemetry
import json

CELL = 0.0001
HYPER = Path(r"Data/EOS/EOS_ndvi_all_fields_wgs84.hyper")
geo = json.loads(Path("site/data/parcels.geojson").read_text(encoding="utf-8"))
geoms = {f["properties"]["id"]: shape(f["geometry"]) for f in geo["features"]}

for a in [7, 11, 26]:
    for b in [7, 11, 26]:
        if a == b:
            continue
        contained = geoms[a].centroid.within(geoms[b])
        coverage = geoms[a].intersection(geoms[b]).area / geoms[a].area
        print(f"{a} centroid in {b}? {contained}; {a} covered by {b}: {coverage:.3f}")
