/** Multi-farm switcher + Sentinel-2 NDVI scene scrubber/player. */
(() => {
  const farmState = {
    farms: [],
    farmId: "hallabat",
    farmMeta: null,
    ndvi: null,
    sceneIndex: 0,
    overlay: null,
    playing: false,
    timer: null,
  };

  const els = {
    switch: document.getElementById("farm-switch"),
    title: document.getElementById("farm-title"),
    player: document.getElementById("ndvi-player"),
    scrubber: document.getElementById("ndvi-scrubber"),
    dateLabel: document.getElementById("ndvi-date-label"),
    sceneMeta: document.getElementById("ndvi-scene-meta"),
    play: document.getElementById("ndvi-play"),
    prev: document.getElementById("ndvi-prev"),
    next: document.getElementById("ndvi-next"),
    speed: document.getElementById("ndvi-speed"),
  };

  function getMap() {
    // Reuse the Leaflet map created in app.js
    const mapEl = document.getElementById("map");
    // Leaflet stores map on the container
    return mapEl && mapEl._leaflet_id ? mapEl._leaflet() || null : null;
  }

  // More reliable: listen for custom event from app.js
  let mapRef = null;
  let parcelsLayerRef = null;
  let plantedLayerRef = null;
  let setStatus = (msg) => {
    const el = document.getElementById("status");
    if (!el) return;
    el.textContent = msg || "";
    el.hidden = !msg;
  };

  window.HallabatFarms = {
    attach({ map, parcelsLayer, plantedLayer, statusFn }) {
      mapRef = map;
      parcelsLayerRef = parcelsLayer;
      plantedLayerRef = plantedLayer;
      if (statusFn) setStatus = statusFn;
      init();
    },
    getFarmId: () => farmState.farmId,
  };

  async function loadJson(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error(`Failed ${path}`);
    return res.json();
  }

  async function init() {
    try {
      const index = await loadJson("data/farms/index.json");
      farmState.farms = index.farms || [];
      renderFarmSwitch();
      await selectFarm(farmState.farmId || farmState.farms[0]?.id || "hallabat");
    } catch (err) {
      console.warn("Farm index not ready yet", err);
    }
  }

  function renderFarmSwitch() {
    if (!els.switch) return;
    els.switch.innerHTML = farmState.farms
      .map((f) => {
        const selected = f.id === farmState.farmId ? "true" : "false";
        return `<button type="button" class="farm-chip" role="tab" data-farm="${f.id}" aria-selected="${selected}">${f.name.replace(" Olive Farm", "").replace(" Farm", "")}</button>`;
      })
      .join("");
    els.switch.querySelectorAll(".farm-chip").forEach((btn) => {
      btn.addEventListener("click", () => selectFarm(btn.dataset.farm));
    });
  }

  async function selectFarm(farmId) {
    stopPlay();
    farmState.farmId = farmId;
    renderFarmSwitch();
    farmState.farmMeta = await loadJson(`data/farms/${farmId}/meta.json`);
    if (els.title) els.title.textContent = farmState.farmMeta.name;

    const parcels = await loadJson(`data/farms/${farmId}/parcels.geojson`);
    if (parcelsLayerRef) {
      parcelsLayerRef.clearLayers();
      parcelsLayerRef.addData(parcels);
    }
    if (plantedLayerRef) plantedLayerRef.clearLayers();

    const b = farmState.farmMeta.bbox;
    if (mapRef) {
      mapRef.fitBounds(
        [
          [b[1], b[0]],
          [b[3], b[2]],
        ],
        { padding: [40, 40] }
      );
    }

    // Notify app.js so Hallabat-specific seasonal analysis can pause/resume
    window.dispatchEvent(
      new CustomEvent("farm-changed", {
        detail: { farmId, meta: farmState.farmMeta },
      })
    );

    await loadNdviIndex(farmId);
  }

  async function loadNdviIndex(farmId) {
    clearOverlay();
    farmState.ndvi = null;
    farmState.sceneIndex = 0;
    try {
      const index = await loadJson(`data/farms/${farmId}/ndvi/index.json`);
      farmState.ndvi = index;
      const n = index.scenes?.length || 0;
      if (!n) {
        els.player.hidden = true;
        setStatus("NDVI scenes still downloading…");
        return;
      }
      els.player.hidden = false;
      els.scrubber.min = "0";
      els.scrubber.max = String(n - 1);
      // Start near latest
      farmState.sceneIndex = n - 1;
      els.scrubber.value = String(farmState.sceneIndex);
      showScene(farmState.sceneIndex);
      setStatus(`${n} NDVI scenes loaded`);
      setTimeout(() => setStatus(""), 2000);
    } catch {
      els.player.hidden = true;
      setStatus("NDVI time series not ready for this farm yet");
      setTimeout(() => setStatus(""), 2500);
    }
  }

  function clearOverlay() {
    if (farmState.overlay && mapRef) {
      mapRef.removeLayer(farmState.overlay);
      farmState.overlay = null;
    }
  }

  function showScene(idx) {
    if (!farmState.ndvi?.scenes?.length || !mapRef) return;
    const scenes = farmState.ndvi.scenes;
    const i = Math.max(0, Math.min(scenes.length - 1, idx));
    farmState.sceneIndex = i;
    const scene = scenes[i];
    const bbox = farmState.ndvi.bbox || farmState.farmMeta.bbox;
    const url = `data/farms/${farmState.farmId}/ndvi/${scene.preview}`;
    const bounds = [
      [bbox[1], bbox[0]],
      [bbox[3], bbox[2]],
    ];

    if (farmState.overlay) {
      farmState.overlay.setUrl(url);
      farmState.overlay.setBounds(bounds);
    } else {
      farmState.overlay = L.imageOverlay(url, bounds, {
        opacity: 0.85,
        interactive: false,
        zIndex: 450,
      }).addTo(mapRef);
    }

    els.dateLabel.textContent = scene.date;
    const mean = scene.meanNdvi != null ? `NDVI ${scene.meanNdvi}` : "";
    const planted =
      scene.plantedDonum != null ? `· ${scene.plantedDonum} donum planted` : "";
    const clear =
      scene.clearFraction != null ? `· ${Math.round(scene.clearFraction * 100)}% clear` : "";
    els.sceneMeta.textContent = `${mean} ${planted} ${clear}`.trim();
    els.scrubber.value = String(i);
  }

  function step(delta) {
    if (!farmState.ndvi?.scenes?.length) return;
    const n = farmState.ndvi.scenes.length;
    showScene((farmState.sceneIndex + delta + n) % n);
  }

  function stopPlay() {
    farmState.playing = false;
    if (farmState.timer) {
      clearInterval(farmState.timer);
      farmState.timer = null;
    }
    if (els.play) els.play.textContent = "Play";
  }

  function togglePlay() {
    if (!farmState.ndvi?.scenes?.length) return;
    if (farmState.playing) {
      stopPlay();
      return;
    }
    farmState.playing = true;
    els.play.textContent = "Pause";
    const ms = Number(els.speed.value) || 350;
    farmState.timer = setInterval(() => step(1), ms);
  }

  function bind() {
    els.scrubber?.addEventListener("input", () => {
      stopPlay();
      showScene(Number(els.scrubber.value));
    });
    els.prev?.addEventListener("click", () => {
      stopPlay();
      step(-1);
    });
    els.next?.addEventListener("click", () => {
      stopPlay();
      step(1);
    });
    els.play?.addEventListener("click", togglePlay);
    els.speed?.addEventListener("change", () => {
      if (farmState.playing) {
        stopPlay();
        togglePlay();
      }
    });
  }

  bind();
})();
