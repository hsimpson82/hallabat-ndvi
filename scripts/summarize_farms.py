import re
import zipfile
from pathlib import Path


def parse(path: Path):
    if path.suffix.lower() == ".kml":
        text = path.read_text(encoding="utf-8")
    else:
        with zipfile.ZipFile(path) as z:
            name = next(n for n in z.namelist() if n.endswith(".kml"))
            text = z.read(name).decode("utf-8")
    title = re.search(r"<name>(.*?)</name>", text).group(1)
    area_m = re.search(r'name="area".*?<value>(.*?)</value>', text, re.S)
    area = float(area_m.group(1)) if area_m else None
    coords = re.search(r"<coordinates>(.*?)</coordinates>", text, re.S).group(1).strip().split()
    pts = [(float(c.split(",")[0]), float(c.split(",")[1])) for c in coords]
    lons = [p[0] for p in pts]
    lats = [p[1] for p in pts]
    return title, area, min(lons), min(lats), max(lons), max(lats)


for farm, folder in [("Abdalla", "Abdalla"), ("Hamza", "Hamza")]:
    print("===", farm, "===")
    total = 0.0
    for p in sorted(Path(folder).iterdir()):
        if p.suffix.lower() not in (".kml", ".kmz"):
            continue
        title, area, xmin, ymin, xmax, ymax = parse(p)
        total += area or 0
        donum = (area / 1000) if area else 0
        print(
            f"{p.name}: {title} area_m2={area:.1f} (~{donum:.2f} donum) "
            f"bbox lon {xmin:.5f}-{xmax:.5f} lat {ymin:.5f}-{ymax:.5f}"
        )
    print(f"TOTAL area_m2={total:.1f} (~{total/1000:.2f} donum)\n")
