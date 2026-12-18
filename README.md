# Hallabat NDVI planted area

Analysis of cultivated land parcels in Hallabat, Jordan, based on EOS NDVI imagery (2016–2025).

The interactive website lives in [`site/`](site/):

- [`site/index.html`](site/index.html) — planted-area map by year/season (Hallabat EOS NDVI)
- [`site/ndvi.html`](site/ndvi.html) — Sentinel-2 NDVI / NDMI time series for Hallabat, Abdalla, and Hamza (map heatmap, play/scrubber, YoY Jun–Dec chart, parcel filters)

## Data logic (matches Tableau)

- **Planted** when NDVI > threshold (default 0.40)
- **Season**: Spring if image month &lt; 6, otherwise Autumn
- **Area (donum)** = distinct planted pixels ÷ 10

## Preview locally

```bash
cd site
python -m http.server 8080
```

HTTPS (needed for iPhone location on your phone):

```bash
python scripts/serve_https.py
```

Then open the printed `https://…:8443` URL. Safari will warn about the self-signed certificate — tap Advanced → Proceed.

## Rebuild web data

```bash
python scripts/build_site_data.py
```

Source extract: `Data/EOS/EOS_ndvi_all_fields_wgs84.hyper`

## Farms + dense NDVI time series

Parcels:

- `Abdalla/` — cousin’s olive farm (4 KML parcels)
- `Hamza/` — friend’s farm (3 KML + 1 KMZ)
- Hallabat — existing EOS NDVI parcels 7 / 11 / 26

Build farm GeoJSON:

```bash
python scripts/build_farm_geometries.py
```

Pull Sentinel-2 NDVI (~2016–today). **Not true daily** — Sentinel-2 revisit is ~5 days; the script keeps every usable clear scene:

```bash
python scripts/fetch_ndvi_timeseries.py --farm all
# or one farm / year while testing:
python scripts/fetch_ndvi_timeseries.py --farm hamza --year 2024
```

Outputs land in `site/data/farms/<farm>/ndvi/` (PNG previews + float16 arrays + `index.json`).

NDMI (moisture) aligned to the same clear dates:

```bash
python scripts/fetch_ndmi_timeseries.py --farm all
```

Large `arrays/` folders are gitignored; previews + `index.json` + `per_parcel.json` are what the site needs on GitHub Pages.

## Publish on GitHub Pages (public HTTPS)

This repo is set up so GitHub Pages serves the `site/` folder via GitHub Actions.

### 1. Create a GitHub repository

1. Go to [https://github.com/new](https://github.com/new)
2. Name it e.g. `hallabat-ndvi`
3. Leave it **empty** (no README / .gitignore / license)
4. Click **Create repository**

### 2. Push this project

In PowerShell, from this folder (`Hallabat`):

```powershell
git init -b main
git add .
git commit -m "Add Hallabat NDVI planted-area map"
git remote add origin https://github.com/YOUR_USERNAME/hallabat-ndvi.git
git push -u origin main
```

Replace `YOUR_USERNAME` and the repo name with yours.

### 3. Turn on GitHub Pages

1. Open the repo on GitHub → **Settings** → **Pages**
2. Under **Build and deployment** → **Source**, choose **GitHub Actions**
3. Wait for the workflow **Deploy Hallabat site to GitHub Pages** to finish (see the **Actions** tab)

### 4. Open the live site

Your site URL will be:

`https://YOUR_USERNAME.github.io/hallabat-ndvi/`

That URL is **HTTPS**, so **My location** can prompt on iPhone.

### Updating later

After you change files:

```powershell
git add .
git commit -m "Update Hallabat map"
git push
```

Pages redeploys automatically from `main`.
