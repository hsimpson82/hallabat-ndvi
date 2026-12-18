"""Count Sentinel-2 + Landsat scenes available for each farm (last 10 years)."""
from __future__ import annotations

import json
from pathlib import Path

import planetary_computer
import pystac_client

ROOT = Path(__file__).resolve().parents[1]
FARMS = ROOT / "site" / "data" / "farms"
# Approx last 10 years from today (2026-12)
DATETIME = "2016-01-01/2026-12-16"


def main() -> None:
    catalog = pystac_client.Client.open(
        "https://planetarycomputer.microsoft.com/api/stac/v1",
        modifier=planetary_computer.sign_inplace,
    )
    for farm_dir in sorted(FARMS.iterdir()):
        if not farm_dir.is_dir():
            continue
        meta = json.loads((farm_dir / "meta.json").read_text(encoding="utf-8"))
        bbox = meta["bbox"]
        print(f"\n=== {meta['id']} {meta['name']} bbox={bbox} ===")
        for collection, cloud_q in (
            ("sentinel-2-l2a", {"eo:cloud_cover": {"lt": 60}}),
            ("landsat-c2-l2", {"eo:cloud_cover": {"lt": 60}}),
        ):
            search = catalog.search(
                collections=[collection],
                bbox=bbox,
                datetime=DATETIME,
                query=cloud_q,
            )
            # item_collection can be heavy; use matched if available
            try:
                n = search.matched()
            except Exception:
                n = len(list(search.items()))
            print(f"  {collection}: {n} scenes (cloud < 60%)")


if __name__ == "__main__":
    main()
