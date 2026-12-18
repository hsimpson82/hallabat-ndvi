(() => {
  const state = {
    farms: [],
    farmId: null,
    farmMeta: null,
    parcels: null,
    measure: "ndvi",
    index: null,
    perParcel: {},
    selected: new Set(),
    sceneIndexPos: 0,
    overlay: null,
    parcelsLayer: null,
    playing: false,
    timer: null,
    chart: null,
    chartMode: "yoy",
    half: "h2",
    yMin: null,
    yMax: null,
    xMinDay: 151,
    xMaxDay: 364,
    water: null,
    waterChart: null,
    drawLayer: null,
    filterPolygon: null,
    filterParcelIds: null,
    areaMeans: {},
  };

  const HALF_RANGES = {
    h1: { min: 0, max: 150 }, // Jan–May
    h2: { min: 151, max: 364 }, // Jun–Dec
    full: { min: 0, max: 364 },
  };

  const els = {
    farmTabs: document.getElementById("farm-tabs"),
    measureTabs: document.getElementById("measure-tabs"),
    parcelToggles: document.getElementById("parcel-toggles"),
    selectAll: document.getElementById("select-all"),
    selectNone: document.getElementById("select-none"),
    dateLabel: document.getElementById("date-label"),
    sceneMeta: document.getElementById("scene-meta"),
    scrubber: document.getElementById("scrubber"),
    prev: document.getElementById("prev"),
    next: document.getElementById("next"),
    play: document.getElementById("play"),
    speed: document.getElementById("speed"),
    landSummary: document.getElementById("land-summary"),
    status: document.getElementById("status"),
    chartTitle: document.getElementById("chart-title"),
    chartCaption: document.getElementById("chart-caption"),
    chartModes: document.getElementById("chart-modes"),
    chartCanvas: document.getElementById("ndvi-chart"),
    yMinLabel: document.getElementById("y-min-label"),
    yMaxLabel: document.getElementById("y-max-label"),
    yMinSlider: document.getElementById("y-min-slider"),
    yMaxSlider: document.getElementById("y-max-slider"),
    yAuto: document.getElementById("y-auto"),
    axisBar: document.getElementById("axis-bar"),
    xScaleBlock: document.getElementById("x-scale-block"),
    xHalfTabs: document.getElementById("x-half-tabs"),
    xMinSlider: document.getElementById("x-min-slider"),
    xMaxSlider: document.getElementById("x-max-slider"),
    xMinLabel: document.getElementById("x-min-label"),
    xMaxLabel: document.getElementById("x-max-label"),
    waterCanvas: document.getElementById("water-chart"),
    waterCard: document.getElementById("water-card"),
    waterCardCaption: document.getElementById("water-card-caption"),
    waterList: document.getElementById("water-list"),
    drawArea: document.getElementById("draw-area"),
    clearArea: document.getElementById("clear-area"),
    areaFilterStatus: document.getElementById("area-filter-status"),
  };

  const map = L.map("map", { zoomControl: true });
  // Keep drawn polygons above the NDVI/NDMI image overlay (overlayPane = 400).
  map.createPane("drawPane");
  map.getPane("drawPane").style.zIndex = 450;
  map.getPane("drawPane").style.pointerEvents = "none";

  const DRAW_STYLE = {
    pane: "drawPane",
    color: "#f0c56d",
    weight: 3,
    opacity: 1,
    fillColor: "#f0c56d",
    fillOpacity: 0.22,
    interactive: false,
  };

  L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      attribution:
        "Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community",
      maxZoom: 19,
    }
  ).addTo(map);

  state.parcelsLayer = L.geoJSON(null, {
    style: (feature) => parcelStyle(feature.properties.id),
    onEachFeature: (feature, layer) => {
      const id = String(feature.properties.id);
      const name = feature.properties.parcelId || id;
      layer.bindTooltip(`Parcel ${name}`, { sticky: true });
      layer.on("click", () => toggleParcel(id));
    },
  }).addTo(map);

  state.drawLayer = new L.FeatureGroup().addTo(map);
  let drawHandler = null;

  if (typeof L.Draw !== "undefined") {
    map.on(L.Draw.Event.CREATED, (e) => {
      stopDrawHandler();
      state.drawLayer.clearLayers();
      // Rebuild in drawPane — the Draw temp layer lives under the NDVI overlay.
      const poly = L.polygon(e.layer.getLatLngs(), DRAW_STYLE);
      state.drawLayer.addLayer(poly);
      applyDrawnPolygon(poly);
    });
  }

  function measureLabel() {
    return state.measure === "ndmi" ? "NDMI" : "NDVI";
  }

  function meanKey() {
    return state.measure === "ndmi" ? "meanNdmi" : "meanNdvi";
  }

  function dataRoot(farmId = state.farmId) {
    return `data/farms/${farmId}/${state.measure}`;
  }

  function setStatus(msg) {
    els.status.textContent = msg || "";
  }

  async function loadJson(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`Failed to load ${path}`);
    return res.json();
  }

  function parcelColor(id) {
    const fixed = { "7": "#c4a35a", "11": "#6f9e4e", "26": "#4f8ea8" };
    if (fixed[id]) return fixed[id];
    let hash = 0;
    const s = String(id);
    for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
    const palette = ["#c4a35a", "#6f9e4e", "#4f8ea8", "#8a5a2b", "#3d6b3a", "#b08d57"];
    return palette[hash % palette.length];
  }

  function parcelStyle(id) {
    const on = state.selected.has(String(id));
    return {
      color: parcelColor(id),
      weight: on ? 2.8 : 1.2,
      fillColor: parcelColor(id),
      fillOpacity: on ? 0.08 : 0.02,
      opacity: on ? 1 : 0.35,
    };
  }

  /** Old years = light/faded green; recent years = dark green. */
  function yearGreen(index, count) {
    const t = count <= 1 ? 1 : index / (count - 1);
    const r = Math.round(198 + (18 - 198) * t);
    const g = Math.round(220 + (52 - 220) * t);
    const b = Math.round(168 + (28 - 168) * t);
    const a = 0.38 + 0.62 * t;
    return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
  }

  function syncUrl() {
    const params = new URLSearchParams();
    if (state.farmId) params.set("farm", state.farmId);
    if (state.measure !== "ndvi") params.set("measure", state.measure);
    history.replaceState({}, "", `?${params.toString()}`);
  }

  async function init() {
    const params = new URLSearchParams(location.search);
    const measure = params.get("measure");
    if (measure === "ndmi" || measure === "ndvi") state.measure = measure;

    const index = await loadJson("data/farms/index.json");
    state.farms = index.farms || [];
    renderFarmTabs();
    syncMeasureTabs();
    const start = params.get("farm") || state.farms[0]?.id || "hallabat";
    await selectFarm(start);
    bind();
  }

  function renderFarmTabs() {
    els.farmTabs.innerHTML = state.farms
      .map((f) => {
        const label = f.name.replace(" Olive Farm", "").replace(" Farm", "");
        const selected = f.id === state.farmId ? "true" : "false";
        return `<button type="button" role="tab" data-farm="${f.id}" aria-selected="${selected}">${label}</button>`;
      })
      .join("");
  }

  function syncMeasureTabs() {
    els.measureTabs?.querySelectorAll("button[data-measure]").forEach((btn) => {
      btn.setAttribute(
        "aria-selected",
        btn.dataset.measure === state.measure ? "true" : "false"
      );
    });
  }

  async function selectFarm(farmId) {
    stopPlay();
    clearAreaFilter(false);
    state.farmId = farmId;
    renderFarmTabs();
    state.farmMeta = await loadJson(`data/farms/${farmId}/meta.json`);
    state.parcels = await loadJson(`data/farms/${farmId}/parcels.geojson`);
    await loadWater(farmId);

    state.selected = new Set(
      state.parcels.features.map((f) => String(f.properties.id))
    );
    state.parcelsLayer.clearLayers();
    state.parcelsLayer.addData(state.parcels);
    renderParcelToggles();
    renderLandSummary();

    syncUrl();
    await loadMeasure(farmId);
    fitFarmBounds();
  }

  function fitFarmBounds() {
    const b = state.farmMeta?.bbox;
    if (!b) return;
    map.invalidateSize();
    map.fitBounds(
      [
        [b[1], b[0]],
        [b[3], b[2]],
      ],
      { padding: [40, 40], maxZoom: 15 }
    );
  }

  async function loadWater(farmId) {
    state.water = null;
    const file = state.farmMeta?.water?.file || "water.json";
    try {
      state.water = await loadJson(`data/farms/${farmId}/${file}`);
    } catch {
      state.water = null;
    }
    updateWaterChart();
  }

  async function selectMeasure(measure) {
    if (measure !== "ndvi" && measure !== "ndmi") return;
    if (measure === state.measure) return;
    stopPlay();
    state.measure = measure;
    state.yMin = null;
    state.yMax = null;
    applyHalfPreset(state.half, false);
    syncMeasureTabs();
    syncUrl();
    await loadMeasure(state.farmId);
  }

  function renderParcelToggles() {
    els.parcelToggles.innerHTML = state.parcels.features
      .map((f) => {
        const id = String(f.properties.id);
        const label = f.properties.parcelId || id;
        const donum = f.properties.areaDonum;
        const pressed = state.selected.has(id) ? "true" : "false";
        const size = donum != null ? ` · ${donum}` : "";
        return `<button type="button" class="chip" data-id="${id}" aria-pressed="${pressed}">${label}${size}</button>`;
      })
      .join("");
    els.parcelToggles.querySelectorAll(".chip").forEach((btn) => {
      btn.addEventListener("click", () => toggleParcel(btn.dataset.id));
    });
  }

  function toggleParcel(id) {
    id = String(id);
    if (state.selected.has(id)) {
      if (state.selected.size === 1) return;
      state.selected.delete(id);
    } else {
      state.selected.add(id);
    }
    els.parcelToggles.querySelectorAll(".chip").forEach((btn) => {
      btn.setAttribute(
        "aria-pressed",
        state.selected.has(btn.dataset.id) ? "true" : "false"
      );
    });
    state.parcelsLayer.setStyle((feature) => parcelStyle(feature.properties.id));
    updateAreaUi();
    updateChart();
    updateSceneMeta();
    renderLandSummary();
  }

  function renderLandSummary() {
    const feats = state.parcels.features;
    const activeIds = activeParcelIds();
    const selected = feats.filter((f) => activeIds.has(String(f.properties.id)));
    const total = selected.reduce((s, f) => s + (f.properties.areaDonum || 0), 0);
    const annual = state.water?.annual || [];
    const latest = annual.length ? annual[annual.length - 1] : null;
    const waterRow = latest
      ? `<li><span>Water ${latest.year}</span><strong>${latest.consumption.toLocaleString()} m³</strong></li>`
      : "";
    const areaRow = state.filterParcelIds
      ? `<li><span>Drawn filter</span><strong>${state.filterParcelIds.size} parcels hit</strong></li>`
      : "";
    els.landSummary.innerHTML = `
      <li><span>Farm</span><strong>${state.farmMeta.name}</strong></li>
      <li><span>Index</span><strong>${measureLabel()}</strong></li>
      <li><span>In average</span><strong>${selected.length} / ${feats.length}</strong></li>
      <li><span>Area in average</span><strong>${total.toFixed(2)} donum</strong></li>
      ${areaRow}
      ${waterRow}
    `;
  }

  function stopDrawHandler() {
    if (drawHandler) {
      drawHandler.disable();
      drawHandler = null;
    }
    if (els.drawArea) els.drawArea.setAttribute("aria-pressed", "false");
  }

  function setAreaStatus(msg, show = true) {
    if (!els.areaFilterStatus) return;
    if (!show || !msg) {
      els.areaFilterStatus.hidden = true;
      els.areaFilterStatus.textContent = "";
      return;
    }
    els.areaFilterStatus.hidden = false;
    els.areaFilterStatus.textContent = msg;
  }

  function updateAreaUi() {
    const active = !!(state.filterParcelIds && state.filterParcelIds.size);
    if (els.clearArea) els.clearArea.hidden = !state.filterPolygon;
    if (!state.filterPolygon) {
      setAreaStatus("", false);
      return;
    }
    if (!active) {
      setAreaStatus(
        "Drawn area does not cover any selected parcels — adjust the polygon or parcel chips."
      );
      return;
    }
    const n = activeParcelIds().size;
    setAreaStatus(
      `Area filter on · ${n} selected parcel${n === 1 ? "" : "s"} in the average.`
    );
  }

  function clearAreaFilter(redraw = true) {
    stopDrawHandler();
    state.drawLayer?.clearLayers();
    state.filterPolygon = null;
    state.filterParcelIds = null;
    state.areaMeans = {};
    updateAreaUi();
    if (redraw) {
      updateChart();
      updateSceneMeta();
      renderLandSummary();
    }
  }

  function pointInRing(latlng, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const yi = ring[i].lat;
      const xi = ring[i].lng;
      const yj = ring[j].lat;
      const xj = ring[j].lng;
      const intersect =
        yi > latlng.lat !== yj > latlng.lat &&
        latlng.lng < ((xj - xi) * (latlng.lat - yi)) / (yj - yi || 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function featureOuterRings(feature) {
    const g = feature.geometry;
    if (!g) return [];
    const toLatLngs = (coords) =>
      coords.map(([lng, lat]) => L.latLng(lat, lng));
    if (g.type === "Polygon") return [toLatLngs(g.coordinates[0])];
    if (g.type === "MultiPolygon") {
      return g.coordinates.map((poly) => toLatLngs(poly[0]));
    }
    return [];
  }

  function ringCentroid(ring) {
    if (!ring.length) return null;
    let lat = 0;
    let lng = 0;
    for (const p of ring) {
      lat += p.lat;
      lng += p.lng;
    }
    return L.latLng(lat / ring.length, lng / ring.length);
  }

  function parcelHitsPolygon(feature, drawRing) {
    const rings = featureOuterRings(feature);
    for (const ring of rings) {
      const c = ringCentroid(ring);
      if (c && pointInRing(c, drawRing)) return true;
      for (const p of ring) {
        if (pointInRing(p, drawRing)) return true;
      }
      for (const p of drawRing) {
        if (pointInRing(p, ring)) return true;
      }
    }
    return false;
  }

  function parcelsIntersectingPolygon(drawRing) {
    const ids = new Set();
    if (!state.parcels?.features?.length || !drawRing?.length) return ids;
    for (const f of state.parcels.features) {
      if (parcelHitsPolygon(f, drawRing)) {
        ids.add(String(f.properties.id));
      }
    }
    return ids;
  }

  function applyDrawnPolygon(layer) {
    const latlngs = layer.getLatLngs();
    const ring = Array.isArray(latlngs[0]) ? latlngs[0] : latlngs;
    state.filterPolygon = ring;
    state.filterParcelIds = parcelsIntersectingPolygon(ring);
    state.areaMeans = {};
    updateAreaUi();
    updateChart();
    updateSceneMeta();
    renderLandSummary();
  }

  function toggleDrawArea() {
    if (drawHandler) {
      stopDrawHandler();
      updateAreaUi();
      return;
    }
    if (typeof L.Draw === "undefined") {
      setAreaStatus("Drawing tools failed to load.");
      return;
    }
    // Start a fresh shape; keep existing filter until the new polygon is finished.
    drawHandler = new L.Draw.Polygon(map, {
      allowIntersection: false,
      showArea: false,
      shapeOptions: { ...DRAW_STYLE, interactive: true },
    });
    drawHandler.enable();
    if (els.drawArea) els.drawArea.setAttribute("aria-pressed", "true");
    setAreaStatus("Click the map to draw a polygon. Click the first point to finish.");
  }

  function destroyWaterChart() {
    if (state.waterChart) {
      state.waterChart.destroy();
      state.waterChart = null;
    }
  }

  function updateWaterChart() {
    const annual = state.water?.annual || [];
    if (!annual.length || typeof Chart === "undefined" || !els.waterCard) {
      if (els.waterCard) els.waterCard.hidden = true;
      destroyWaterChart();
      return;
    }

    const meter = state.farmMeta?.water?.meter || state.water.meter || "";
    if (els.waterCardCaption) {
      els.waterCardCaption.textContent = meter
        ? `Meter ${meter} · year to 31 Dec`
        : "Calendar year to 31 Dec";
    }
    if (els.waterList) {
      els.waterList.innerHTML = annual
        .map(
          (r) =>
            `<li><span>${r.year}</span><strong>${r.consumption.toLocaleString()} m³</strong></li>`
        )
        .join("");
    }
    els.waterCard.hidden = false;

    const labels = annual.map((r) => String(r.year));
    const values = annual.map((r) => r.consumption);
    const scene = state.index?.scenes?.[state.sceneIndexPos];
    const curYear = scene ? parseIso(scene.date).y : null;
    const colors = annual.map((r) =>
      r.year === curYear ? "#3d6b3a" : "rgba(61, 107, 58, 0.45)"
    );

    destroyWaterChart();
    if (!els.waterCanvas) return;
    state.waterChart = new Chart(els.waterCanvas.getContext("2d"), {
      type: "bar",
      data: {
        labels,
        datasets: [
          {
            label: "Water m³",
            data: values,
            backgroundColor: colors,
            borderColor: "#3d6b3a",
            borderWidth: 1,
            borderRadius: 6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const row = annual[ctx.dataIndex];
                if (!row) return "";
                return `${row.consumption.toLocaleString()} m³ · bill ${row.debit.toLocaleString()} JD`;
              },
            },
          },
        },
        scales: {
          x: {
            ticks: { color: "#6b5e4e" },
            grid: { display: false },
          },
          y: {
            beginAtZero: false,
            ticks: {
              color: "#6b5e4e",
              callback: (v) => Number(v).toLocaleString(),
            },
            grid: { color: "rgba(44,36,24,0.08)" },
          },
        },
      },
    });

  }

  async function loadMeasure(farmId) {
    clearOverlay();
    state.index = null;
    state.perParcel = {};
    state.sceneIndexPos = 0;
    const label = measureLabel();
    if (els.chartTitle) {
      els.chartTitle.textContent = `Average ${label} over time`;
    }

    try {
      state.index = await loadJson(`${dataRoot(farmId)}/index.json`);
    } catch {
      setStatus(
        state.measure === "ndmi"
          ? "NDMI scenes still downloading for this farm…"
          : `${label} scenes still downloading for this farm…`
      );
      destroyChart();
      els.scrubber.max = "0";
      els.dateLabel.textContent = "—";
      els.sceneMeta.textContent = "No scenes yet";
      return;
    }

    try {
      state.perParcel = await loadJson(`${dataRoot(farmId)}/per_parcel.json`);
    } catch {
      state.perParcel = {};
    }

    const n = state.index.scenes?.length || 0;
    if (!n) {
      setStatus(`No clear ${label} scenes saved yet — download still running.`);
      destroyChart();
      return;
    }

    els.scrubber.min = "0";
    els.scrubber.max = String(n - 1);
    state.sceneIndexPos = n - 1;
    els.scrubber.value = String(state.sceneIndexPos);
    showScene(state.sceneIndexPos);
    updateChart();
    setStatus(
      `${n} Sentinel-2 ${label} scenes · ${Object.keys(state.perParcel).length} with parcel averages`
    );
  }

  function clearOverlay() {
    if (state.overlay) {
      map.removeLayer(state.overlay);
      state.overlay = null;
    }
  }

  function showScene(idx) {
    const scenes = state.index?.scenes || [];
    if (!scenes.length) return;
    const i = Math.max(0, Math.min(scenes.length - 1, idx));
    state.sceneIndexPos = i;
    const scene = scenes[i];
    const bbox = state.index.bbox || state.farmMeta.bbox;
    const url = `${dataRoot()}/${scene.preview}`;
    const bounds = [
      [bbox[1], bbox[0]],
      [bbox[3], bbox[2]],
    ];

    if (state.overlay) {
      state.overlay.setUrl(url);
      state.overlay.setBounds(bounds);
    } else {
      state.overlay = L.imageOverlay(url, bounds, {
        opacity: 0.85,
        interactive: false,
      }).addTo(map);
    }

    // Keep the filter polygon above the refreshed heatmap.
    if (state.drawLayer) state.drawLayer.bringToFront();

    els.dateLabel.textContent = scene.date;
    els.scrubber.value = String(i);
    updateSceneMeta();
    syncChartCrosshair();
    highlightWaterYear();
    requestAnimationFrame(() => map.invalidateSize());
  }

  function highlightWaterYear() {
    if (!state.waterChart || !state.water?.annual) return;
    const scene = state.index?.scenes?.[state.sceneIndexPos];
    const curYear = scene ? parseIso(scene.date).y : null;
    state.waterChart.data.datasets[0].backgroundColor = state.water.annual.map(
      (r) => (r.year === curYear ? "#3d6b3a" : "rgba(61, 107, 58, 0.35)")
    );
    state.waterChart.update("none");
  }

  function activeParcelIds() {
    if (state.filterParcelIds) {
      const out = new Set();
      for (const id of state.selected) {
        if (state.filterParcelIds.has(id)) out.add(id);
      }
      return out;
    }
    return state.selected;
  }

  function avgForScene(scene) {
    const date = scene.date;
    const key = meanKey();
    const parcelStats = state.perParcel[date];
    const ids = activeParcelIds();
    if (parcelStats && ids.size) {
      let sum = 0;
      let weight = 0;
      for (const id of ids) {
        const row = parcelStats[id];
        if (!row || row[key] == null || !row.validPixels) continue;
        sum += row[key] * row.validPixels;
        weight += row.validPixels;
      }
      if (weight > 0) return sum / weight;
      if (state.filterParcelIds) return null;
    }
    if (state.filterParcelIds) return null;
    return scene[key];
  }

  function updateSceneMeta() {
    const scene = state.index?.scenes?.[state.sceneIndexPos];
    if (!scene) return;
    const avg = avgForScene(scene);
    const label = measureLabel();
    const avgTxt = avg != null ? `Avg ${label} ${avg.toFixed(3)}` : `Avg ${label} —`;
    const clear =
      scene.clearFraction != null
        ? `· ${Math.round(scene.clearFraction * 100)}% clear`
        : "";
    els.sceneMeta.textContent = `${avgTxt} ${clear} · scene ${state.sceneIndexPos + 1}/${state.index.scenes.length}`;
  }

  function destroyChart() {
    if (state.chart) {
      state.chart.destroy();
      state.chart = null;
    }
  }

  function parseIso(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    return { y, m, d };
  }

  /** Day of year, 0 = Jan 1 (non-leap calendar used for YoY overlay). */
  function dayOfYear(iso) {
    const { m, d } = parseIso(iso);
    const date = Date.UTC(2021, m - 1, d);
    const start = Date.UTC(2021, 0, 1);
    return Math.round((date - start) / 86400000);
  }

  function doyLabel(day) {
    const marks = [
      [0, "Jan"],
      [31, "Feb"],
      [59, "Mar"],
      [90, "Apr"],
      [120, "May"],
      [151, "Jun"],
      [181, "Jul"],
      [212, "Aug"],
      [243, "Sep"],
      [273, "Oct"],
      [304, "Nov"],
      [334, "Dec"],
    ];
    for (let i = marks.length - 1; i >= 0; i--) {
      if (day >= marks[i][0]) return marks[i][1];
    }
    return "";
  }

  function doyLabelShort(day) {
    const d = new Date(Date.UTC(2021, 0, 1 + day));
    return d.toLocaleString("en", { month: "short", day: "numeric", timeZone: "UTC" });
  }

  function resetYAuto() {
    state.yMin = null;
    state.yMax = null;
  }

  function applyHalfPreset(half, redraw = true) {
    if (state.chartMode !== "yoy") return;
    const range = HALF_RANGES[half] || HALF_RANGES.h2;
    state.half = HALF_RANGES[half] ? half : "h2";
    state.xMinDay = range.min;
    state.xMaxDay = range.max;
    resetYAuto();
    syncHalfTabs();
    if (redraw) updateChart();
  }

  function syncHalfTabs() {
    const yoy = state.chartMode === "yoy";
    els.xHalfTabs?.querySelectorAll("button[data-half]").forEach((btn) => {
      btn.disabled = !yoy;
      btn.setAttribute(
        "aria-pressed",
        yoy && btn.dataset.half === state.half ? "true" : "false"
      );
    });
  }

  function sceneValue(scene) {
    const v = avgForScene(scene);
    if (v == null) return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n === 0) return null;
    return n;
  }

  function autoYScaleFromValues(values) {
    const nums = values.filter((v) => v != null && Number.isFinite(v) && v !== 0);
    if (!nums.length) {
      return state.measure === "ndmi"
        ? { min: -0.2, max: 0.4 }
        : { min: 0.05, max: 0.45 };
    }
    let min = Math.min(...nums);
    let max = Math.max(...nums);
    if (min === max) {
      min -= 0.05;
      max += 0.05;
    } else {
      const pad = Math.max(0.01, (max - min) * 0.12);
      min -= pad;
      max += pad;
    }
    return {
      min: Math.floor(min * 100) / 100,
      max: Math.ceil(max * 100) / 100,
    };
  }

  function resolveYScale(values) {
    const auto = autoYScaleFromValues(values);
    const min = state.yMin != null ? state.yMin : auto.min;
    const max = state.yMax != null ? state.yMax : auto.max;
    if (!(max > min)) return auto;
    return { min, max, auto };
  }

  function resolveXScale() {
    const preset = HALF_RANGES[state.half] || HALF_RANGES.h2;
    const min = state.xMinDay != null ? state.xMinDay : preset.min;
    const max = state.xMaxDay != null ? state.xMaxDay : preset.max;
    if (!(max > min)) return { min: preset.min, max: preset.max };
    return { min, max };
  }

  function clampPair(min, max, lo, hi, minGap) {
    let a = Math.max(lo, Math.min(hi, min));
    let b = Math.max(lo, Math.min(hi, max));
    if (b < a + minGap) {
      if (a + minGap <= hi) b = a + minGap;
      else a = Math.max(lo, b - minGap);
    }
    return [a, b];
  }

  function syncYInputs(yScale) {
    const min = yScale.min;
    const max = yScale.max;
    if (els.yMinLabel) els.yMinLabel.textContent = min.toFixed(2);
    if (els.yMaxLabel) els.yMaxLabel.textContent = max.toFixed(2);
    // Slider uses hundredths: -0.20 → -20
    if (els.yMinSlider && document.activeElement !== els.yMinSlider) {
      els.yMinSlider.value = String(Math.round(min * 100));
    }
    if (els.yMaxSlider && document.activeElement !== els.yMaxSlider) {
      els.yMaxSlider.value = String(Math.round(max * 100));
    }
  }

  function syncXInputs(xScale) {
    if (!els.xMinSlider || !els.xMaxSlider) return;
    if (document.activeElement !== els.xMinSlider) {
      els.xMinSlider.value = String(xScale.min);
    }
    if (document.activeElement !== els.xMaxSlider) {
      els.xMaxSlider.value = String(xScale.max);
    }
    if (els.xMinLabel) els.xMinLabel.textContent = doyLabel(xScale.min) || doyLabelShort(xScale.min);
    if (els.xMaxLabel) els.xMaxLabel.textContent = doyLabel(xScale.max) || doyLabelShort(xScale.max);
  }

  function applyYSliders() {
    let min = Number(els.yMinSlider.value) / 100;
    let max = Number(els.yMaxSlider.value) / 100;
    [min, max] = clampPair(min, max, -0.2, 1, 0.02);
    state.yMin = Math.round(min * 100) / 100;
    state.yMax = Math.round(max * 100) / 100;
    updateChart();
  }

  function applyXSliders() {
    let min = Number(els.xMinSlider.value);
    let max = Number(els.xMaxSlider.value);
    [min, max] = clampPair(min, max, 0, 364, 7);
    state.xMinDay = Math.round(min);
    state.xMaxDay = Math.round(max);
    updateChart();
  }

  function syncChartModeButtons() {
    if (!els.chartModes) return;
    els.chartModes.querySelectorAll("button[data-mode]").forEach((btn) => {
      btn.setAttribute(
        "aria-pressed",
        btn.dataset.mode === state.chartMode ? "true" : "false"
      );
    });
    const yoy = state.chartMode === "yoy";
    if (els.xScaleBlock) els.xScaleBlock.hidden = !yoy;
    if (els.xHalfTabs) {
      els.xHalfTabs.hidden = false;
      els.xHalfTabs.classList.toggle("is-disabled", !yoy);
      els.xHalfTabs.setAttribute("aria-disabled", yoy ? "false" : "true");
    }
    syncHalfTabs();
  }

  function updateChart() {
    const scenes = state.index?.scenes || [];
    if (!scenes.length || typeof Chart === "undefined") return;
    syncChartModeButtons();
    if (state.chartMode === "yoy") {
      updateYoyChart(scenes);
    } else {
      updateFullChart(scenes);
    }
  }

  function updateFullChart(scenes) {
    const label = measureLabel();
    const labels = scenes.map((s) => s.date);
    const values = scenes.map((s) => sceneValue(s));
    const yScale = resolveYScale(values);
    syncYInputs(yScale);

    const hasParcelStats = Object.keys(state.perParcel).length > 0;
    const yNote =
      state.yMin != null || state.yMax != null ? "manual Y" : "auto Y";
    els.chartCaption.textContent = hasParcelStats
      ? `${chartScopeNote()} · pixel-weighted avg · ${yNote}`
      : `Whole-farm average · ${yNote}`;

    const cursor = values.map((v, i) =>
      i === state.sceneIndexPos ? v : null
    );

    destroyChart();
    state.chart = new Chart(els.chartCanvas.getContext("2d"), {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: `Avg ${label}`,
            data: values,
            borderColor: "#3d6b3a",
            backgroundColor: "rgba(111, 158, 78, 0.18)",
            fill: true,
            pointRadius: 0,
            pointHoverRadius: 4,
            borderWidth: 2,
            tension: 0.15,
            spanGaps: false,
          },
          {
            label: "Current scene",
            data: cursor,
            borderColor: "#8a5a2b",
            backgroundColor: "#c4a35a",
            pointRadius: 5,
            pointHoverRadius: 6,
            showLine: false,
            order: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            filter: (item) => item.datasetIndex === 0,
            callbacks: {
              label: (ctx) =>
                ctx.parsed.y == null
                  ? "No data"
                  : `${label} ${ctx.parsed.y.toFixed(3)}`,
            },
          },
        },
        scales: {
          x: {
            ticks: {
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 8,
              color: "#6b5e4e",
            },
            grid: { color: "rgba(44,36,24,0.06)" },
          },
          y: {
            min: yScale.min,
            max: yScale.max,
            title: { display: true, text: label, color: "#6b5e4e" },
            ticks: { color: "#6b5e4e" },
            grid: { color: "rgba(44,36,24,0.08)" },
          },
        },
        onClick: (_evt, elements) => {
          if (!elements.length) return;
          stopPlay();
          showScene(elements[0].index);
        },
      },
    });
  }

  function chartScopeNote() {
    const totalCount = state.parcels.features.length;
    const active = activeParcelIds().size;
    if (state.filterParcelIds) {
      return `Drawn area · ${active} parcels`;
    }
    return `${active}/${totalCount} parcels`;
  }

  function updateYoyChart(scenes) {
    const label = measureLabel();
    const byYear = new Map();
    for (let i = 0; i < scenes.length; i++) {
      const scene = scenes[i];
      const day = dayOfYear(scene.date);
      if (day == null) continue;
      const v = sceneValue(scene);
      if (v == null) continue;
      const year = parseIso(scene.date).y;
      if (!byYear.has(year)) byYear.set(year, []);
      byYear.get(year).push({ x: day, y: v, sceneIndex: i, date: scene.date });
    }

    const years = [...byYear.keys()].sort((a, b) => a - b);
    const allVals = years.flatMap((y) => byYear.get(y).map((p) => p.y));
    const yScale = resolveYScale(allVals);
    const xScale = resolveXScale();
    syncYInputs(yScale);
    syncXInputs(xScale);

    const yNote =
      state.yMin != null || state.yMax != null ? "manual Y" : "auto Y";
    const xNote = `${doyLabelShort(xScale.min)}–${doyLabelShort(xScale.max)}`;
    els.chartCaption.textContent = `${chartScopeNote()} · ${xNote} · ${yNote} (${years.length} years)`;

    const current = scenes[state.sceneIndexPos];
    const curDay = current ? dayOfYear(current.date) : null;
    const curYear = current ? parseIso(current.date).y : null;
    const curVal =
      curDay != null && curYear != null ? sceneValue(current) : null;

    const datasets = years.map((year, idx) => {
      const color = yearGreen(idx, years.length);
      const pts = byYear.get(year).slice().sort((a, b) => a.x - b.x);
      return {
        label: String(year),
        data: pts,
        borderColor: color,
        backgroundColor: color,
        pointRadius: 1.5,
        pointHoverRadius: 4,
        borderWidth: year === curYear ? 2.6 : 1.4,
        tension: 0.2,
        spanGaps: true,
        fill: false,
        parsing: false,
      };
    });

    if (curDay != null && curVal != null) {
      datasets.push({
        label: "Current",
        data: [{ x: curDay, y: curVal }],
        borderColor: "#1a1610",
        backgroundColor: "#c4a35a",
        pointRadius: 6,
        pointHoverRadius: 7,
        showLine: false,
        parsing: false,
        order: 0,
      });
    }

    destroyChart();
    state.chart = new Chart(els.chartCanvas.getContext("2d"), {
      type: "line",
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "nearest", intersect: false, axis: "x" },
        plugins: {
          legend: {
            display: true,
            position: "bottom",
            labels: {
              boxWidth: 10,
              boxHeight: 10,
              color: "#6b5e4e",
              font: { size: 11 },
              filter: (item) => item.text !== "Current",
            },
          },
          tooltip: {
            callbacks: {
              title: (items) => {
                const raw = items[0]?.raw;
                if (!raw) return "";
                return raw.date || `${doyLabelShort(raw.x)} · day ${raw.x}`;
              },
              label: (ctx) => {
                if (ctx.parsed.y == null) return "No data";
                return `${ctx.dataset.label}: ${ctx.parsed.y.toFixed(3)}`;
              },
            },
          },
        },
        scales: {
          x: {
            type: "linear",
            min: xScale.min,
            max: xScale.max,
            title: { display: false },
            afterBuildTicks: (axis) => {
              const marks = [
                0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334,
              ].filter((v) => v >= axis.min && v <= axis.max);
              axis.ticks = (marks.length ? marks : [axis.min, axis.max]).map(
                (value) => ({ value })
              );
            },
            ticks: {
              color: "#6b5e4e",
              maxRotation: 0,
              callback: (val) => doyLabel(val) || doyLabelShort(val),
            },
            grid: { color: "rgba(44,36,24,0.06)" },
          },
          y: {
            min: yScale.min,
            max: yScale.max,
            title: { display: true, text: label, color: "#6b5e4e" },
            ticks: { color: "#6b5e4e" },
            grid: { color: "rgba(44,36,24,0.08)" },
          },
        },
        onClick: (_evt, elements) => {
          if (!elements.length) return;
          const el = elements[0];
          const ds = state.chart.data.datasets[el.datasetIndex];
          const pt = ds.data[el.index];
          if (pt?.sceneIndex == null) return;
          stopPlay();
          showScene(pt.sceneIndex);
        },
      },
    });
  }

  function syncChartCrosshair() {
    if (!state.chart) return;
    if (state.chartMode === "yoy") {
      const scenes = state.index?.scenes || [];
      const current = scenes[state.sceneIndexPos];
      const curDay = current ? dayOfYear(current.date) : null;
      const curVal = current && curDay != null ? sceneValue(current) : null;
      const curYear = current ? parseIso(current.date).y : null;

      state.chart.data.datasets.forEach((ds) => {
        if (ds.label === "Current") return;
        const year = Number(ds.label);
        ds.borderWidth = year === curYear ? 2.6 : 1.4;
      });

      let cursor = state.chart.data.datasets.find((d) => d.label === "Current");
      if (!cursor) {
        cursor = {
          label: "Current",
          data: [],
          borderColor: "#1a1610",
          backgroundColor: "#c4a35a",
          pointRadius: 6,
          pointHoverRadius: 7,
          showLine: false,
          parsing: false,
          order: 0,
        };
        state.chart.data.datasets.push(cursor);
      }
      cursor.data =
        curDay != null && curVal != null ? [{ x: curDay, y: curVal }] : [];
      state.chart.update("none");
      return;
    }
    const values = state.chart.data.datasets[0].data;
    if (!state.chart.data.datasets[1]) return;
    state.chart.data.datasets[1].data = values.map((v, i) =>
      i === state.sceneIndexPos ? v : null
    );
    state.chart.update("none");
  }

  function step(delta) {
    const n = state.index?.scenes?.length || 0;
    if (!n) return;
    showScene((state.sceneIndexPos + delta + n) % n);
  }

  function stopPlay() {
    state.playing = false;
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    els.play.textContent = "Play";
  }

  function togglePlay() {
    if (!state.index?.scenes?.length) return;
    if (state.playing) {
      stopPlay();
      return;
    }
    state.playing = true;
    els.play.textContent = "Pause";
    const ms = Number(els.speed.value) || 350;
    state.timer = setInterval(() => step(1), ms);
  }

  function bind() {
    els.farmTabs.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-farm]");
      if (!btn) return;
      selectFarm(btn.dataset.farm);
    });
    els.measureTabs?.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-measure]");
      if (!btn) return;
      selectMeasure(btn.dataset.measure);
    });
    els.selectAll.addEventListener("click", () => {
      state.selected = new Set(
        state.parcels.features.map((f) => String(f.properties.id))
      );
      renderParcelToggles();
      state.parcelsLayer.setStyle((f) => parcelStyle(f.properties.id));
      updateAreaUi();
      updateChart();
      updateSceneMeta();
      renderLandSummary();
    });
    els.selectNone.addEventListener("click", () => {
      const first = String(state.parcels.features[0]?.properties.id);
      state.selected = new Set(first ? [first] : []);
      renderParcelToggles();
      state.parcelsLayer.setStyle((f) => parcelStyle(f.properties.id));
      updateAreaUi();
      updateChart();
      updateSceneMeta();
      renderLandSummary();
    });
    els.scrubber.addEventListener("input", () => {
      stopPlay();
      showScene(Number(els.scrubber.value));
    });
    els.prev.addEventListener("click", () => {
      stopPlay();
      step(-1);
    });
    els.next.addEventListener("click", () => {
      stopPlay();
      step(1);
    });
    els.play.addEventListener("click", togglePlay);
    els.speed.addEventListener("change", () => {
      if (state.playing) {
        stopPlay();
        togglePlay();
      }
    });
    els.chartModes?.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-mode]");
      if (!btn) return;
      if (btn.dataset.mode === state.chartMode) return;
      state.chartMode = btn.dataset.mode;
      resetYAuto();
      updateChart();
    });
    els.xHalfTabs?.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-half]");
      if (!btn || btn.disabled) return;
      if (btn.dataset.half === state.half) {
        resetYAuto();
        updateChart();
        return;
      }
      applyHalfPreset(btn.dataset.half, true);
    });
    els.yMinSlider?.addEventListener("input", applyYSliders);
    els.yMaxSlider?.addEventListener("input", applyYSliders);
    els.yAuto?.addEventListener("click", () => {
      resetYAuto();
      updateChart();
    });
    els.xMinSlider?.addEventListener("input", applyXSliders);
    els.xMaxSlider?.addEventListener("input", applyXSliders);
    els.drawArea?.addEventListener("click", toggleDrawArea);
    els.clearArea?.addEventListener("click", () => clearAreaFilter(true));
    syncHalfTabs();
    syncChartModeButtons();
    window.addEventListener("resize", () => map.invalidateSize());
  }

  init().catch((err) => {
    console.error(err);
    setStatus("Failed to load analysis page");
  });
})();
