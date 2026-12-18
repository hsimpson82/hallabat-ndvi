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
    yMin: null,
    yMax: null,
    water: null,
    waterChart: null,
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
    yMin: document.getElementById("y-min"),
    yMax: document.getElementById("y-max"),
    yAuto: document.getElementById("y-auto"),
    waterCanvas: document.getElementById("water-chart"),
    waterCard: document.getElementById("water-card"),
    waterCardCaption: document.getElementById("water-card-caption"),
    waterList: document.getElementById("water-list"),
  };

  const map = L.map("map", { zoomControl: true });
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
    updateChart();
    updateSceneMeta();
    renderLandSummary();
  }

  function renderLandSummary() {
    const feats = state.parcels.features;
    const selected = feats.filter((f) => state.selected.has(String(f.properties.id)));
    const total = selected.reduce((s, f) => s + (f.properties.areaDonum || 0), 0);
    const annual = state.water?.annual || [];
    const latest = annual.length ? annual[annual.length - 1] : null;
    const waterRow = latest
      ? `<li><span>Water ${latest.year}</span><strong>${latest.consumption.toLocaleString()} m³</strong></li>`
      : "";
    els.landSummary.innerHTML = `
      <li><span>Farm</span><strong>${state.farmMeta.name}</strong></li>
      <li><span>Index</span><strong>${measureLabel()}</strong></li>
      <li><span>Selected parcels</span><strong>${selected.length} / ${feats.length}</strong></li>
      <li><span>Selected area</span><strong>${total.toFixed(2)} donum</strong></li>
      ${waterRow}
    `;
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

  function avgForScene(scene) {
    const date = scene.date;
    const key = meanKey();
    const parcelStats = state.perParcel[date];
    if (parcelStats && state.selected.size) {
      let sum = 0;
      let weight = 0;
      for (const id of state.selected) {
        const row = parcelStats[id];
        if (!row || row[key] == null || !row.validPixels) continue;
        sum += row[key] * row.validPixels;
        weight += row.validPixels;
      }
      if (weight > 0) return sum / weight;
    }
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

  /** Days since June 1 (0 = Jun 1). Null outside Jun–Dec. */
  function seasonDay(iso) {
    const { y, m, d } = parseIso(iso);
    if (m < 6) return null;
    const date = Date.UTC(y, m - 1, d);
    const jun1 = Date.UTC(y, 5, 1);
    return Math.round((date - jun1) / 86400000);
  }

  function seasonDayLabel(day) {
    const marks = [
      [0, "Jun"],
      [30, "Jul"],
      [61, "Aug"],
      [92, "Sep"],
      [122, "Oct"],
      [153, "Nov"],
      [183, "Dec"],
    ];
    for (let i = marks.length - 1; i >= 0; i--) {
      if (day >= marks[i][0]) return marks[i][1];
    }
    return "";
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

  function syncYInputs(yScale) {
    if (!els.yMin || !els.yMax) return;
    if (document.activeElement !== els.yMin) {
      els.yMin.value =
        state.yMin != null ? String(state.yMin) : String(yScale.auto?.min ?? yScale.min);
    }
    if (document.activeElement !== els.yMax) {
      els.yMax.value =
        state.yMax != null ? String(state.yMax) : String(yScale.auto?.max ?? yScale.max);
    }
  }

  function readYInput(el) {
    const raw = el.value.trim();
    if (raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  function applyYInputs() {
    state.yMin = readYInput(els.yMin);
    state.yMax = readYInput(els.yMax);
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

    const selectedCount = state.selected.size;
    const totalCount = state.parcels.features.length;
    const hasParcelStats = Object.keys(state.perParcel).length > 0;
    const yNote =
      state.yMin != null || state.yMax != null ? "manual Y" : "auto Y";
    els.chartCaption.textContent = hasParcelStats
      ? `${selectedCount}/${totalCount} parcels · pixel-weighted avg · ${yNote}`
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

  function updateYoyChart(scenes) {
    const label = measureLabel();
    const byYear = new Map();
    for (let i = 0; i < scenes.length; i++) {
      const scene = scenes[i];
      const day = seasonDay(scene.date);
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
    syncYInputs(yScale);

    const selectedCount = state.selected.size;
    const totalCount = state.parcels.features.length;
    const yNote =
      state.yMin != null || state.yMax != null ? "manual Y" : "auto Y";
    els.chartCaption.textContent = `${selectedCount}/${totalCount} parcels · Jun–Dec by year · ${yNote} (${years.length} years)`;

    const current = scenes[state.sceneIndexPos];
    const curDay = current ? seasonDay(current.date) : null;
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
                return raw.date || `${seasonDayLabel(raw.x)} · day ${raw.x}`;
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
            min: 0,
            max: 213,
            title: { display: false },
            afterBuildTicks: (axis) => {
              axis.ticks = [0, 30, 61, 92, 122, 153, 183].map((value) => ({
                value,
              }));
            },
            ticks: {
              color: "#6b5e4e",
              maxRotation: 0,
              callback: (val) => seasonDayLabel(val),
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
      const curDay = current ? seasonDay(current.date) : null;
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
      updateChart();
      updateSceneMeta();
      renderLandSummary();
    });
    els.selectNone.addEventListener("click", () => {
      const first = String(state.parcels.features[0]?.properties.id);
      state.selected = new Set(first ? [first] : []);
      renderParcelToggles();
      state.parcelsLayer.setStyle((f) => parcelStyle(f.properties.id));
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
      state.chartMode = btn.dataset.mode;
      updateChart();
    });
    els.yMin?.addEventListener("change", applyYInputs);
    els.yMax?.addEventListener("change", applyYInputs);
    els.yMin?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") applyYInputs();
    });
    els.yMax?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") applyYInputs();
    });
    els.yAuto?.addEventListener("click", () => {
      state.yMin = null;
      state.yMax = null;
      updateChart();
    });
    window.addEventListener("resize", () => map.invalidateSize());
  }

  init().catch((err) => {
    console.error(err);
    setStatus("Failed to load analysis page");
  });
})();
