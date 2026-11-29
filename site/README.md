# Hallabat planted-area map

Interactive map of NDVI-based planted area for parcels **7**, **11**, and **26** in Hallabat, Jordan (2016–2025).

## Features

- Select one or more parcels
- Filter by year and season (Spring = Jan–May, Autumn = Jun–Dec)
- See planted area in **donum** and planted pixels on the map
- Show your current location relative to the parcels

## Local preview

From this folder:

```bash
python -m http.server 8080
```

Open http://localhost:8080

## Rebuild data from the Tableau Hyper extract

From the repo root:

```bash
python scripts/build_site_data.py
```

## GitHub Pages

Publish the `site/` folder as the Pages root (or copy its contents to `docs/` / branch `gh-pages`).
