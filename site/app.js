(() => {
  const state = {
    meta: null,
    summary: [],
    timeline: [],
    parcelsLayer: null,
    plantedLayer: null,
    userLayer: null,
    selectedParcels: new Set(),
    year: null,
    season: "Spring",
    threshold: 0.4,
    pixelCache: new Map(), // parcelId -> {coords, totalDonum}
    seasonCache: new Map(), // `${id}_${year}_${season}` -> {ndvi, imageDates}
    landBounds: null,
    farmId: "hallabat",
    waterByYear: new Map(), // year -> consumption m³
  };

  const els = {
    parcelToggles: document.getElementById("parcel-toggles"),
    timeline: document.getElementById("timeline"),
    timelineCaption: document.getElementById("timeline-caption"),
    timelineTooltip: document.getElementById("timeline-tooltip"),
    timelineCard: document.querySelector(".timeline-card"),
    totalDonum: document.getElementById("total-donum"),
    parcelStats: document.getElementById("parcel-stats"),
    parcelInfoCards: document.getElementById("parcel-info-cards"),
    imageDates: document.getElementById("image-dates"),
    activePeriod: document.getElementById("active-period"),
    summaryBody: document.getElementById("summary-body"),
    locateBtn: document.getElementById("locate-btn"),
    resetBtn: document.getElementById("reset-btn"),
    sheet: document.getElementById("sheet"),
    sheetGrab: document.getElementById("sheet-grab"),
    sheetToggle: document.getElementById("sheet-toggle"),
    sheetToggleText: document.querySelector(".sheet-toggle-text"),
    sheetScrim: document.getElementById("sheet-scrim"),
    sheetBody: document.getElementById("sheet-body"),
    status: document.getElementById("status"),
    threshold: document.getElementById("threshold"),
    thresholdValue: document.getElementById("threshold-value"),
    legendMin: document.getElementById("legend-min"),
    seasonButtons: [...document.querySelectorAll(".season-toggle button")],
  };

  const map = L.map("map", {
    zoomControl: true,
    attributionControl: true,
  });

  const imagery = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      attribution:
        "Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community",
      maxZoom: 19,
    }
  );
  const streets = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19,
  });
  imagery.addTo(map);
  L.control.layers({ Satellite: imagery, Streets: streets }, {}, { position: "bottomright" }).addTo(map);

  state.parcelsLayer = L.geoJSON(null, {
    style: featureStyle,
    onEachFeature: (feature, layer) => {
      const id = feature.properties.id;
      layer.bindTooltip(() => parcelPopupHtml(id, true), {
        sticky: true,
        opacity: 0.95,
        className: "parcel-tip",
      });
      layer.bindPopup(() => parcelPopupHtml(id, false), { className: "parcel-popup" });
      layer.on("click", () => {
        if (!state.selectedParcels.has(id)) toggleParcel(id, true);
      });
    },
  }).addTo(map);

  state.plantedLayer = L.layerGroup().addTo(map);
  state.userLayer = L.layerGroup().addTo(map);

  function parcelColor(id) {
    const colors = {
      7: "#c4a35a",
      11: "#6f9e4e",
      26: "#4f8ea8",
      "7": "#c4a35a",
      "11": "#6f9e4e",
      "26": "#4f8ea8",
    };
    if (colors[id]) return colors[id];
    // Stable color from id string for cadastral parcels
    const s = String(id);
    let hash = 0;
    for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
    const palette = ["#c4a35a", "#6f9e4e", "#4f8ea8", "#8a5a2b", "#3d6b3a", "#b08d57"];
    return palette[hash % palette.length];
  }

  function featureStyle(feature) {
    const on = state.selectedParcels.has(feature.properties.id);
    return {
      color: parcelColor(feature.properties.id),
      weight: on ? 2.8 : 1.5,
      fillColor: parcelColor(feature.properties.id),
      fillOpacity: on ? 0.12 : 0.03,
      opacity: on ? 1 : 0.4,
    };
  }

  function ndviColor(ndvi) {
    const span = Math.max(0.2, 1 - state.threshold);
    const t = Math.max(0, Math.min(1, (ndvi - state.threshold) / span));
    if (t < 0.5) return lerpColor("#c4a35a", "#6f9e4e", t * 2);
    return lerpColor("#6f9e4e", "#1f5c2e", (t - 0.5) * 2);
  }

  function lerpColor(a, b, t) {
    const pa = hexToRgb(a);
    const pb = hexToRgb(b);
    return `rgb(${Math.round(pa.r + (pb.r - pa.r) * t)},${Math.round(
      pa.g + (pb.g - pa.g) * t
    )},${Math.round(pa.b + (pb.b - pa.b) * t)})`;
  }

  function hexToRgb(hex) {
    const h = hex.replace("#", "");
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }

  function threshKey(value = state.threshold) {
    return value.toFixed(2);
  }

  function nearestThreshold(value) {
    const opts = state.meta?.thresholdOptions || [0.4];
    return opts.reduce((best, t) =>
      Math.abs(t - value) < Math.abs(best - value) ? t : best
    );
  }

  function plantedDonum(row) {
    const key = threshKey();
    if (row.byThreshold && row.byThreshold[key] != null) return row.byThreshold[key];
    return row.plantedDonum || 0;
  }

  function parcelProfile(parcelId) {
    // Hallabat numeric parcels use EOS summary; other farms use GeoJSON props
    const meta = state.meta.parcels.find((p) => p.id === parcelId || String(p.id) === String(parcelId));
    const rows = state.summary.filter(
      (r) => r.parcelId === parcelId || String(r.parcelId) === String(parcelId)
    );
    let totalDonum = meta?.totalDonum ?? rows[0]?.totalDonum ?? 0;
    if (!rows.length && state.parcelsLayer) {
      state.parcelsLayer.eachLayer((layer) => {
        if (String(layer.feature?.properties?.id) === String(parcelId)) {
          totalDonum = layer.feature.properties.areaDonum || totalDonum;
        }
      });
    }
    let maxPlanted = 0;
    let maxYear = null;
    let maxSeason = null;
    rows.forEach((r) => {
      const value = plantedDonum(r);
      if (value > maxPlanted) {
        maxPlanted = value;
        maxYear = r.year;
        maxSeason = r.season;
      }
    });
    const share = totalDonum > 0 ? maxPlanted / totalDonum : 0;
    return {
      id: parcelId,
      name: meta?.name || `Parcel ${parcelId}`,
      totalDonum,
      maxPlanted,
      maxYear,
      maxSeason,
      maxShare: share,
    };
  }

  function parcelPopupHtml(parcelId, compact) {
    const p = parcelProfile(parcelId);
    const peak =
      p.maxYear != null
        ? `${p.maxPlanted.toFixed(1)} donum · ${p.maxSeason} ${p.maxYear}`
        : "No peak season";
    if (compact) {
      return `${p.name} · ${p.totalDonum.toFixed(1)} donum · peak ${p.maxPlanted.toFixed(1)}`;
    }
    return `<div class="popup-card">
      <strong>${p.name}</strong>
      <div>Total size: <b>${p.totalDonum.toFixed(1)} donum</b></div>
      <div>Max planted (any season): <b>${p.maxPlanted.toFixed(1)} donum</b></div>
      <div class="popup-sub">${peak}${p.totalDonum ? ` · ${(p.maxShare * 100).toFixed(0)}% of parcel` : ""}</div>
      <div class="popup-sub">At NDVI &gt; ${state.threshold.toFixed(2)}</div>
    </div>`;
  }

  function renderParcelInfo() {
    const ids = [...state.selectedParcels].sort((a, b) => a - b);
    els.parcelInfoCards.innerHTML = ids
      .map((id) => {
        const p = parcelProfile(id);
        const peakLabel =
          p.maxYear != null
            ? `${p.maxSeason} ${p.maxYear} · ${(p.maxShare * 100).toFixed(0)}% of parcel`
            : "No planted season yet";
        return `<article class="parcel-card" style="border-left: 4px solid ${parcelColor(id)}">
          <div class="parcel-card-head">
            <strong>${p.name}</strong>
            <span>Hallabat</span>
          </div>
          <div class="parcel-metrics">
            <div class="parcel-metric">
              <span class="label">Total size</span>
              <span class="value">${p.totalDonum.toFixed(1)}</span>
              <span class="sub">donum</span>
            </div>
            <div class="parcel-metric">
              <span class="label">Max planted</span>
              <span class="value">${p.maxPlanted.toFixed(1)}</span>
              <span class="sub">${peakLabel}</span>
            </div>
          </div>
        </article>`;
      })
      .join("");
  }

  function setStatus(msg) {
    els.status.textContent = msg || "";
    els.status.hidden = !msg;
  }

  async function loadJson(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`Failed to load ${path}`);
    return res.json();
  }

  function isMobileSheet() {
    return window.matchMedia("(max-width: 899px)").matches;
  }

  function closedSheetY() {
    const h = els.sheet.offsetHeight;
    const styles = getComputedStyle(document.documentElement);
    const peek = parseFloat(styles.getPropertyValue("--sheet-peek")) || 268;
    return Math.max(0, h - peek);
  }

  function setSheetY(px, animate = true) {
    if (!animate) els.sheet.classList.add("is-dragging");
    else els.sheet.classList.remove("is-dragging");
    document.documentElement.style.setProperty("--sheet-y", `${Math.max(0, px)}px`);
  }

  function syncSheetPosition(open = document.body.classList.contains("sheet-open")) {
    if (!isMobileSheet()) {
      document.documentElement.style.setProperty("--sheet-y", "0px");
      els.sheet.classList.remove("is-dragging");
      return;
    }
    setSheetY(open ? 0 : closedSheetY(), true);
  }

  function setSheetOpen(open) {
    document.body.classList.toggle("sheet-open", open);
    els.sheet.setAttribute("aria-expanded", open ? "true" : "false");
    els.sheetToggle.setAttribute("aria-expanded", open ? "true" : "false");
    els.sheetToggleText.textContent = open ? "Close" : "More";
    els.sheetScrim.hidden = !(open && isMobileSheet());
    if (open && isMobileSheet()) els.sheetBody.scrollTop = 0;
    syncSheetPosition(open);
    setTimeout(() => map.invalidateSize(), 280);
  }

  function toggleSheet() {
    setSheetOpen(!document.body.classList.contains("sheet-open"));
  }

  function bindSheetGestures() {
    const drag = {
      active: false,
      moved: false,
      startY: 0,
      originY: 0,
      lastY: 0,
      lastT: 0,
      velocity: 0,
    };
    let suppressClickUntil = 0;

    function eventY(e) {
      if (typeof e.clientY === "number") return e.clientY;
      return e.touches?.[0]?.clientY ?? drag.lastY;
    }

    function shouldIgnoreTarget(target) {
      return Boolean(
        target.closest("#sheet-toggle, .timeline, .season-toggle, input, select, a, label")
      );
    }

    function onPointerDown(e) {
      if (!isMobileSheet()) return;
      if (shouldIgnoreTarget(e.target)) return;
      // When expanded, only drag from the grab header (so body can scroll)
      if (document.body.classList.contains("sheet-open") && !els.sheetGrab.contains(e.target)) {
        return;
      }
      // When collapsed, allow drag from grab + faded body preview
      if (
        !document.body.classList.contains("sheet-open") &&
        !els.sheetGrab.contains(e.target) &&
        !els.sheetBody.contains(e.target) &&
        !e.target.closest(".timeline-card")
      ) {
        return;
      }

      drag.active = true;
      drag.moved = false;
      drag.startY = eventY(e);
      drag.lastY = drag.startY;
      drag.lastT = performance.now();
      drag.velocity = 0;
      drag.originY = document.body.classList.contains("sheet-open") ? 0 : closedSheetY();
      setSheetY(drag.originY, false);
    }

    function onPointerMove(e) {
      if (!drag.active) return;
      const y = eventY(e);
      const now = performance.now();
      const dt = Math.max(1, now - drag.lastT);
      drag.velocity = (y - drag.lastY) / dt;
      drag.lastY = y;
      drag.lastT = now;

      const dy = y - drag.startY;
      if (Math.abs(dy) > 6) drag.moved = true;
      const maxY = closedSheetY();
      const next = Math.min(maxY, Math.max(0, drag.originY + dy));
      setSheetY(next, false);
      if (e.cancelable) e.preventDefault();
    }

    function onPointerUp() {
      if (!drag.active) return;
      drag.active = false;
      if (!drag.moved) {
        // Let click handler open/close; just restore settled position
        syncSheetPosition(document.body.classList.contains("sheet-open"));
        return;
      }
      suppressClickUntil = performance.now() + 350;
      const maxY = closedSheetY();
      const current =
        parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue("--sheet-y")
        ) || 0;
      const flickedUp = drag.velocity < -0.4;
      const flickedDown = drag.velocity > 0.4;
      const progress = 1 - current / Math.max(1, maxY);

      let shouldOpen;
      if (flickedUp) shouldOpen = true;
      else if (flickedDown) shouldOpen = false;
      else shouldOpen = progress > 0.35;

      setSheetOpen(shouldOpen);
    }

    // Expose for click guard
    els.sheetGrab._shouldSuppressClick = () => performance.now() < suppressClickUntil;

    els.sheet.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
  }

  async function init() {
    setStatus("Loading…");
    const [meta, summary, parcels, timeline, water] = await Promise.all([
      loadJson("data/meta.json"),
      loadJson("data/summary.json"),
      loadJson("data/parcels.geojson"),
      loadJson("data/timeline.json"),
      loadJson("data/farms/hallabat/water.json").catch(() => null),
    ]);
    state.meta = meta;
    state.summary = summary;
    state.timeline = timeline;
    state.waterByYear = new Map(
      (water?.annual || []).map((row) => [row.year, row.consumption])
    );
    state.selectedParcels = new Set(meta.parcels.map((p) => p.id));
    state.year = meta.years[meta.years.length - 1];
    state.season = "Spring";
    state.threshold = meta.threshold ?? 0.4;

    els.threshold.min = String(meta.thresholdMin ?? 0.1);
    els.threshold.max = String(meta.thresholdMax ?? 0.8);
    els.threshold.step = String(meta.thresholdStep ?? 0.05);
    els.threshold.value = String(state.threshold);
    syncThresholdLabel();

    const b = meta.defaultBounds;
    state.landBounds = L.latLngBounds([b[1], b[0]], [b[3], b[2]]);

    renderParcelToggles();
    renderTimeline();
    syncSeasonButtons();
    state.parcelsLayer.clearLayers();
    state.parcelsLayer.addData(parcels);
    bindEvents();

    // Prefetch pixel grids for selected parcels
    await Promise.all([...state.selectedParcels].map(loadPixels));
    await refreshPlanted();
    resetToLand(false);
    setStatus("");
  }

  function syncThresholdLabel() {
    els.thresholdValue.textContent = state.threshold.toFixed(2);
    els.legendMin.textContent = state.threshold.toFixed(1);
  }

  function renderParcelToggles() {
    els.parcelToggles.innerHTML = "";
    state.meta.parcels.forEach((p) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip";
      btn.textContent = p.name;
      btn.dataset.id = String(p.id);
      btn.setAttribute("aria-pressed", state.selectedParcels.has(p.id) ? "true" : "false");
      btn.addEventListener("click", () => toggleParcel(p.id));
      els.parcelToggles.appendChild(btn);
    });
  }

  function activityForYear(year) {
    const key = threshKey();
    const rows = state.summary.filter(
      (r) => r.year === year && state.selectedParcels.has(r.parcelId)
    );
    const spring = rows
      .filter((r) => r.season === "Spring")
      .reduce((s, r) => s + (r.byThreshold?.[key] ?? r.plantedDonum ?? 0), 0);
    const autumn = rows
      .filter((r) => r.season === "Autumn")
      .reduce((s, r) => s + (r.byThreshold?.[key] ?? r.plantedDonum ?? 0), 0);
    return { spring, autumn, total: spring + autumn };
  }

  function waterForYear(year) {
    return state.waterByYear.get(year) || 0;
  }

  function renderTimeline() {
    els.timeline.style.setProperty("--year-count", String(state.meta.years.length));
    const maxPlanted = Math.max(
      1,
      ...state.meta.years.map((y) => activityForYear(y).total)
    );
    const maxWater = Math.max(
      1,
      ...state.meta.years.map((y) => waterForYear(y))
    );
    els.timeline.innerHTML = state.meta.years
      .map((year) => {
        const act = activityForYear(year);
        const water = waterForYear(year);
        const springH =
          act.spring > 0 ? Math.max(2, Math.round((act.spring / maxPlanted) * 42)) : 0;
        const autumnH =
          act.autumn > 0 ? Math.max(2, Math.round((act.autumn / maxPlanted) * 42)) : 0;
        const waterH =
          water > 0 ? Math.max(2, Math.round((water / maxWater) * 42)) : 0;
        const selected = year === state.year ? "true" : "false";
        const label = [
          `Spring ${act.spring.toFixed(1)} donum`,
          `Autumn ${act.autumn.toFixed(1)} donum`,
          water ? `Water ${water.toLocaleString()} m³` : "Water —",
        ].join(", ");
        return `<button type="button" class="year-tick" role="option" data-year="${year}" aria-selected="${selected}" aria-label="${year}: ${label}" data-spring="${act.spring.toFixed(1)}" data-autumn="${act.autumn.toFixed(1)}" data-water="${water}">
          <span class="bars" aria-hidden="true">
            <span class="bar" style="height:${springH}px"></span>
            <span class="bar autumn" style="height:${autumnH}px"></span>
            <span class="bar water" style="height:${waterH}px"></span>
          </span>
          <span class="label">${String(year).slice(2)}</span>
        </button>`;
      })
      .join("");
  }

  function hideTimelineTooltip() {
    if (!els.timelineTooltip) return;
    els.timelineTooltip.hidden = true;
  }

  function showTimelineTooltip(btn) {
    if (!els.timelineTooltip || !els.timelineCard || !btn) return;
    const year = btn.dataset.year;
    const spring = Number(btn.dataset.spring || 0);
    const autumn = Number(btn.dataset.autumn || 0);
    const water = Number(btn.dataset.water || 0);
    const waterRow = water
      ? `<div class="tip-row"><span><i class="water"></i>Water</span><strong>${water.toLocaleString()} m³</strong></div>`
      : `<div class="tip-row"><span><i class="water"></i>Water</span><strong>—</strong></div>`;
    els.timelineTooltip.innerHTML = `
      <strong>${year}</strong>
      <div class="tip-row"><span><i class="spring"></i>Spring planted</span><strong>${spring.toFixed(1)} donum</strong></div>
      <div class="tip-row"><span><i class="autumn"></i>Autumn planted</span><strong>${autumn.toFixed(1)} donum</strong></div>
      ${waterRow}
    `;
    els.timelineTooltip.hidden = false;
    const cardRect = els.timelineCard.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const tipWidth = els.timelineTooltip.offsetWidth || 180;
    let left = btnRect.left + btnRect.width / 2 - cardRect.left;
    left = Math.max(tipWidth / 2 + 8, Math.min(left, cardRect.width - tipWidth / 2 - 8));
    // Anchor under the year tick so it stays inside the sheet (not cropped above)
    const top = btnRect.bottom - cardRect.top;
    els.timelineTooltip.style.left = `${left}px`;
    els.timelineTooltip.style.top = `${top}px`;
  }

  function syncSeasonButtons() {
    els.seasonButtons.forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.season === state.season ? "true" : "false");
    });
  }

  async function toggleParcel(id, fromMap = false) {
    if (state.selectedParcels.has(id)) {
      if (state.selectedParcels.size === 1) return;
      state.selectedParcels.delete(id);
    } else {
      state.selectedParcels.add(id);
      await loadPixels(id);
    }
    [...els.parcelToggles.children].forEach((btn) => {
      const pid = Number(btn.dataset.id);
      btn.setAttribute("aria-pressed", state.selectedParcels.has(pid) ? "true" : "false");
    });
    state.parcelsLayer.setStyle(featureStyle);
    renderTimeline();
    await refreshPlanted();
    if (fromMap) fitSelected();
  }

  function rowsForSelection() {
    return state.summary.filter(
      (r) =>
        state.selectedParcels.has(r.parcelId) &&
        r.year === state.year &&
        r.season === state.season
    );
  }

  function renderStats() {
    const rows = rowsForSelection();
    const total = rows.reduce((sum, r) => sum + plantedDonum(r), 0);
    els.totalDonum.textContent = total.toFixed(1);
    els.activePeriod.textContent = `${state.year} · ${state.season}`;
    els.parcelStats.innerHTML = rows
      .map(
        (r) =>
          `<li><span>Parcel ${r.parcelId}</span><strong>${plantedDonum(r).toFixed(1)} donum</strong></li>`
      )
      .join("");
    const dates = [...new Set(rows.flatMap((r) => r.imageDates || []))];
    els.imageDates.textContent = dates.length
      ? `Image date${dates.length > 1 ? "s" : ""}: ${dates.join(", ")}`
      : "No imagery for this selection.";
    els.timelineCaption.textContent = `${state.year} ${state.season} · NDVI > ${state.threshold.toFixed(2)}`;
    renderParcelInfo();
  }

  function renderSummaryTable() {
    const rows = state.summary
      .filter((r) => state.selectedParcels.has(r.parcelId))
      .sort(
        (a, b) =>
          b.year - a.year ||
          a.season.localeCompare(b.season) ||
          a.parcelId - b.parcelId
      );

    els.summaryBody.innerHTML = rows
      .map((r) => {
        const active =
          r.year === state.year && r.season === state.season ? "is-active" : "";
        return `<tr class="${active}" data-year="${r.year}" data-season="${r.season}" data-parcel="${r.parcelId}">
          <td>${r.year}</td>
          <td>${r.season}</td>
          <td>${r.parcelId}</td>
          <td class="num">${plantedDonum(r).toFixed(1)}</td>
        </tr>`;
      })
      .join("");
  }

  async function loadPixels(parcelId) {
    if (state.pixelCache.has(parcelId)) return state.pixelCache.get(parcelId);
    const data = await loadJson(`data/parcels/${parcelId}_pixels.json`);
    state.pixelCache.set(parcelId, data);
    return data;
  }

  async function loadSeason(parcelId) {
    const key = `${parcelId}_${state.year}_${state.season}`;
    if (state.seasonCache.has(key)) return state.seasonCache.get(key);
    const data = await loadJson(
      `data/seasons/${parcelId}_${state.year}_${state.season.toLowerCase()}.json`
    );
    state.seasonCache.set(key, data);
    return data;
  }

  async function refreshPlanted() {
    setStatus("Updating map…");
    els.resetBtn.disabled = true;
    renderStats();
    renderSummaryTable();
    renderTimeline();
    state.plantedLayer.clearLayers();

    try {
      const ids = [...state.selectedParcels];
      const pairs = await Promise.all(
        ids.map(async (id) => {
          const [pixels, season] = await Promise.all([loadPixels(id), loadSeason(id)]);
          return { id, pixels, season };
        })
      );

      const canvasRenderer = L.canvas({ padding: 0.5 });
      pairs.forEach(({ pixels, season }) => {
        const coords = pixels.coords;
        const ndvi = season.ndvi || [];
        for (let i = 0; i < coords.length; i++) {
          const v = ndvi[i];
          if (v == null || v <= state.threshold) continue;
          const [lon, lat] = coords[i];
          L.circleMarker([lat, lon], {
            radius: 3.2,
            color: "#f4efdf",
            weight: 0.4,
            fillColor: ndviColor(v),
            fillOpacity: 0.9,
            renderer: canvasRenderer,
          }).addTo(state.plantedLayer);
        }
      });
      setStatus("");
    } catch (err) {
      console.error(err);
      setStatus("Could not load season layer");
    } finally {
      els.resetBtn.disabled = false;
    }
  }

  function fitSelected() {
    const layers = [];
    state.parcelsLayer.eachLayer((layer) => {
      if (state.selectedParcels.has(layer.feature.properties.id)) layers.push(layer);
    });
    if (!layers.length) return;
    map.fitBounds(L.featureGroup(layers).getBounds().pad(0.18));
  }

  function resetToLand(showStatus = true) {
    if (!state.landBounds) {
      fitSelected();
      return;
    }
    map.fitBounds(state.landBounds.pad(0.2));
    if (showStatus) {
      setStatus("Centered on land");
      setTimeout(() => setStatus(""), 1600);
    }
  }

  function selectYear(year) {
    state.year = Number(year);
    refreshPlanted();
  }

  function onThresholdInput() {
    state.threshold = nearestThreshold(Number(els.threshold.value));
    els.threshold.value = String(state.threshold);
    syncThresholdLabel();
    // Fast path: stats/timeline from precomputed tables; map redraw from cache
    renderStats();
    renderSummaryTable();
    renderTimeline();
    redrawPlantedFromCache();
  }

  function redrawPlantedFromCache() {
    state.plantedLayer.clearLayers();
    const canvasRenderer = L.canvas({ padding: 0.5 });
    for (const id of state.selectedParcels) {
      const pixels = state.pixelCache.get(id);
      const season = state.seasonCache.get(`${id}_${state.year}_${state.season}`);
      if (!pixels || !season) continue;
      const coords = pixels.coords;
      const ndvi = season.ndvi || [];
      for (let i = 0; i < coords.length; i++) {
        const v = ndvi[i];
        if (v == null || v <= state.threshold) continue;
        const [lon, lat] = coords[i];
        L.circleMarker([lat, lon], {
          radius: 3.2,
          color: "#f4efdf",
          weight: 0.4,
          fillColor: ndviColor(v),
          fillOpacity: 0.9,
          renderer: canvasRenderer,
        }).addTo(state.plantedLayer);
      }
    }
  }

  function locateUser() {
    if (!navigator.geolocation) {
      setStatus("Geolocation not supported");
      return;
    }
    setStatus("Finding you…");
    els.locateBtn.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude, accuracy } = pos.coords;
        state.userLayer.clearLayers();
        const marker = L.marker([latitude, longitude], {
          icon: L.divIcon({
            className: "",
            html: '<div class="user-marker" style="width:14px;height:14px"></div>',
            iconSize: [14, 14],
            iconAnchor: [7, 7],
          }),
        }).bindPopup("Your location");
        const accuracyCircle = L.circle([latitude, longitude], {
          radius: accuracy,
          color: "#1d4f91",
          weight: 1,
          fillColor: "#1d4f91",
          fillOpacity: 0.1,
        });
        state.userLayer.addLayer(marker);
        state.userLayer.addLayer(accuracyCircle);

        let bounds = L.latLngBounds([latitude, longitude], [latitude, longitude]);
        if (state.landBounds) bounds = bounds.extend(state.landBounds);
        map.fitBounds(bounds.pad(0.2));
        setStatus("Location shown");
        els.locateBtn.disabled = false;
        setTimeout(() => setStatus(""), 2500);
      },
      (err) => {
        console.error(err);
        setStatus("Location permission denied or unavailable");
        els.locateBtn.disabled = false;
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
    );
  }

  function bindEvents() {
    els.timeline.addEventListener("click", (e) => {
      const btn = e.target.closest(".year-tick");
      if (!btn) return;
      selectYear(btn.dataset.year);
    });

    els.timeline.addEventListener("pointerover", (e) => {
      const btn = e.target.closest(".year-tick");
      if (!btn || !els.timeline.contains(btn)) return;
      showTimelineTooltip(btn);
    });
    els.timeline.addEventListener("pointermove", (e) => {
      const btn = e.target.closest(".year-tick");
      if (!btn || !els.timeline.contains(btn)) return;
      showTimelineTooltip(btn);
    });
    els.timeline.addEventListener("pointerleave", hideTimelineTooltip);
    els.timeline.addEventListener("focusout", (e) => {
      if (!els.timeline.contains(e.relatedTarget)) hideTimelineTooltip();
    });
    els.timeline.addEventListener("focusin", (e) => {
      const btn = e.target.closest(".year-tick");
      if (btn) showTimelineTooltip(btn);
    });

    els.seasonButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.season = btn.dataset.season;
        syncSeasonButtons();
        refreshPlanted();
      });
    });

    els.threshold.addEventListener("input", onThresholdInput);
    els.threshold.addEventListener("change", onThresholdInput);

    els.summaryBody.addEventListener("click", async (e) => {
      const tr = e.target.closest("tr");
      if (!tr) return;
      state.year = Number(tr.dataset.year);
      state.season = tr.dataset.season;
      syncSeasonButtons();
      const parcelId = Number(tr.dataset.parcel);
      if (!state.selectedParcels.has(parcelId)) {
        state.selectedParcels.add(parcelId);
        await loadPixels(parcelId);
        renderParcelToggles();
        state.parcelsLayer.setStyle(featureStyle);
      }
      refreshPlanted();
    });

    els.locateBtn.addEventListener("click", locateUser);
    els.resetBtn.addEventListener("click", () => resetToLand(true));
    els.sheetToggle.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleSheet();
    });
    els.sheetScrim.addEventListener("click", () => setSheetOpen(false));
    bindSheetGestures();
    // Tap the summary / hint to open when collapsed
    els.sheetGrab.addEventListener("click", (e) => {
      if (!isMobileSheet()) return;
      if (e.target.closest("#sheet-toggle")) return;
      if (els.sheetGrab._shouldSuppressClick?.()) return;
      if (document.body.classList.contains("sheet-open")) return;
      setSheetOpen(true);
    });
    window.addEventListener("resize", () => {
      syncSheetPosition();
      map.invalidateSize();
    });
  }

  init()
    .then(() => {
      syncSheetPosition(false);
    })
    .catch((err) => {
      console.error(err);
      setStatus("Failed to load Hallabat data");
    });
})();
