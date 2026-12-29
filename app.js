"use strict";

import {
  gcj02ToWgs84,
  haversineMeters,
  isGcjBasemapMode,
  ringAreaSqMeters,
  wgs84ToGcj02,
} from "./modules/geo.js";
import {
  encodeMediaRelPath,
  escapeHtml,
  renderSimpleMarkdown,
  reviewStatusClass,
  showToast,
} from "./modules/markdown.js";
import { initCompareModal } from "./modules/compare.js";
import { createApiClient } from "./modules/api.js";
import { createScene3dController } from "./modules/scene3d.js";
import { createTiles3dController } from "./modules/tiles3d.js";

// ============================================================================
// 全局状态
// ============================================================================
const state = {
  token: sessionStorage.getItem("uav_token") || "",
  user: null,
  devices: [],
  missions: [],
  visionModels: [],
  models3d: { active_model_id: null, models: [] },
  tiles3d: { active_tileset_id: null, tilesets: [] },
  items: [],
  allItems: [],
  missionTracks: [],
  itemsByCode: new Map(),
  allItemsByCode: new Map(),
  matchedCodeSet: new Set(),
  isFiltered: false,
  showFullTrack: true,
  clusterEnabled: false,
  selectedCode: null,
  selectedDetail: null,
  viewMode: "2d",         // "2d" | "3d_scene" | "3d_tiles" | "3d"
  basemap: "gaode_sat",   // "gaode_sat" (GCJ-02 卫星) | "gaode" (GCJ-02 电子) | "esri" (WGS84)
  colorMode: "type",      // "type" | "device"
  bbox: null,             // [minLon, minLat, maxLon, maxLat] in WGS84
  polygon: null,          // [[lon, lat], ...] in WGS84
  spatialLabel: "",
  isBoxMode: false,
  selectBoxMode: false,
  selectClickMode: false,
  batchSelectedCodes: new Set(),
  measureMode: null,      // null | "distance" | "area"
  measurePoints: [],      // [[lon, lat], ...] in WGS84
  zMode3d: "alt",         // "alt" | "time"
  show3dBasemap: true,
  playTimer: null,
  videoTrackMode: "prop", // "prop" (时间比例法) | "coord" (原生坐标法)
  statsData: null,
  appliedSearchKey: null,
  searchPending: false,
};

let compareModalCtrl = { open: () => {}, close: () => {} };
let scene3dCtrl = null;
let tiles3dCtrl = null;

function isGcjBasemap(mode = state.basemap) {
  return isGcjBasemapMode(mode);
}
function toDisplayLatLng(lon, lat, basemap = state.basemap) {
  if (isGcjBasemap(basemap)) {
    const [gLon, gLat] = wgs84ToGcj02(lon, lat);
    return [gLat, gLon];
  }
  return [lat, lon];
}
function fromDisplayLatLng(lat, lon, basemap = state.basemap) {
  if (isGcjBasemap(basemap)) {
    return gcj02ToWgs84(lon, lat); // returns [wgsLon, wgsLat]
  }
  return [lon, lat];
}

function getPointColor(item, isSelected = false) {
  if (isSelected) return "#ef4444";
  if (state.colorMode === "device") {
    return item.marker_color || "#2563eb";
  }
  if (item.data_type === "ortho_photo") return "#3b82f6";
  if (item.data_type === "oblique_photo") return "#f97316";
  return "#10b981";
}

// ============================================================================
// HTTP API 封装
// ============================================================================

function closeAllOverlayModals() {
  for (const id of [
    "manageModal",
    "createModal",
    "projectModal",
    "editModal",
    "batchEditModal",
    "statsModal",
    "reportCenterModal",
    "videoVisionModal",
    "model3dModal",
    "tiles3dModal",
    "compareModal",
    "lightboxModal",
    "aiChatDrawer",
  ]) {
    document.getElementById(id)?.classList.add("hidden");
  }
  const vo = document.getElementById("vvOrigVideo");
  const vd = document.getElementById("vvDetVideo");
  vo?.pause();
  vd?.pause();
}

const { apiFetch, exportGeoJson } = createApiClient({
  getToken: () => state.token,
  onUnauthorized: () => {
    state.token = "";
    state.user = null;
    sessionStorage.removeItem("uav_token");
    stopFlightPlayback();
    closeAllOverlayModals();
    updateAuthUI();
    bringModalToFront(document.getElementById("loginModal"));
    showToast("登录状态已过期，请重新登录", "warn");
  },
});

// ============================================================================
// 2D Leaflet 地图、鹰眼双向联动、框选与测量工具
// ============================================================================
let map2d = null;
let overviewMap = null;
let canvasRenderer = null;
let gaodeSatLayer = null;
let gaodeSatLabelLayer = null;
let esriLayer = null;
let gaodeLayer = null;
let trackLayerGroup = null;
let arrowLayerGroup = null;
let markerLayerGroup = null;
let clusterLayerGroup = null;
let selectionLayerGroup = null;
let spatialOverlayGroup = null;
let measureLayerGroup = null;
let overviewTrackGroup = null;
let dronePulseMarker = null;
let overviewRect = null;
let markersByCode = new Map();
let latestTrackGroups = [];
let lastHighlightedCode = null;
let dragStartLatLng = null;
let dragTempRect = null;

function initMaps() {
  if (typeof L === "undefined") {
    document.getElementById("map2d").innerHTML =
      '<div style="color:#fff;padding:30px;">Leaflet 地图库加载失败，请检查网络连接（可切换到 3D 时空立方体离线查看）。</div>';
    return;
  }

  map2d = L.map("map2d", {
    zoomControl: true,
    doubleClickZoom: true,
    maxZoom: 21,
    zoomSnap: 1,
    zoomDelta: 1,
    wheelPxPerZoomLevel: 80,
  }).setView(toDisplayLatLng(112.8502, 27.8855), 17);

  canvasRenderer = L.canvas({ padding: 0.5 });

  gaodeSatLayer = L.tileLayer(
    "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}",
    { subdomains: ["1", "2", "3", "4"], maxNativeZoom: 18, maxZoom: 21, attribution: "卫星影像 © 高德地图 (GCJ-02 纠偏)" }
  );
  gaodeSatLabelLayer = L.tileLayer(
    "https://webst0{s}.is.autonavi.com/appmaptile?style=8&x={x}&y={y}&z={z}",
    { subdomains: ["1", "2", "3", "4"], maxNativeZoom: 18, maxZoom: 21, opacity: 0.85 }
  );
  gaodeLayer = L.tileLayer(
    "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
    { subdomains: ["1", "2", "3", "4"], maxNativeZoom: 18, maxZoom: 21, attribution: "电子地图 © 高德地图 (GCJ-02 纠偏)" }
  );
  esriLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { maxNativeZoom: 17, maxZoom: 21, attribution: "卫星影像 © Esri (WGS84)" }
  );

  if (state.basemap === "gaode_sat") {
    gaodeSatLayer.addTo(map2d);
    gaodeSatLabelLayer.addTo(map2d);
  } else if (state.basemap === "gaode") {
    gaodeLayer.addTo(map2d);
  } else {
    esriLayer.addTo(map2d);
  }

  spatialOverlayGroup = L.layerGroup().addTo(map2d);
  trackLayerGroup = L.layerGroup().addTo(map2d);
  arrowLayerGroup = L.layerGroup().addTo(map2d);
  markerLayerGroup = L.layerGroup().addTo(map2d);
  clusterLayerGroup =
    typeof L.markerClusterGroup === "function"
      ? L.markerClusterGroup({ maxClusterRadius: 42, disableClusteringAtZoom: 19, showCoverageOnHover: false }).addTo(map2d)
      : null;
  selectionLayerGroup = L.layerGroup().addTo(map2d);
  measureLayerGroup = L.layerGroup().addTo(map2d);

  // 防止地图上的浮层控件将点击/滚轮事件穿透到底层地图
  ["overviewBox", "measureToolbar", "mapLegend", "batchActionBar"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      L.DomEvent.disableClickPropagation(el);
      L.DomEvent.disableScrollPropagation(el);
    }
  });

  // 鹰眼小图（实时双向联动：显示主图视野矩形与航线概览 + 点击定位主图）
  overviewMap = L.map("overviewMap", {
    attributionControl: false,
    zoomControl: false,
    dragging: false,
    scrollWheelZoom: false,
    doubleClickZoom: false,
  }).setView([27.88, 112.85], 12);

  L.tileLayer(
    "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
    { subdomains: ["1", "2", "3", "4"], maxNativeZoom: 18, maxZoom: 18 }
  ).addTo(overviewMap);

  overviewTrackGroup = L.layerGroup().addTo(overviewMap);
  overviewRect = L.rectangle([[27.88, 112.84], [27.89, 112.86]], {
    color: "#ef4444",
    weight: 2,
    fillOpacity: 0.15,
  }).addTo(overviewMap);

  overviewMap.on("click", (e) => {
    const [wgsLon, wgsLat] = gcj02ToWgs84(e.latlng.lng, e.latlng.lat);
    map2d.panTo(toDisplayLatLng(wgsLon, wgsLat), { animate: true, duration: 0.25 });
  });

  map2d.on("move zoom moveend zoomend resize", syncOverviewBounds);
  map2d.on("zoomend", renderTrackArrows);
  map2d.on("dragstart", () => {
    if (state.playTimer) stopFlightPlayback();
  });

  // 空间框选检索 / 地图拉框批量选点（共用拖拽手势，按当前激活模式区分颜色与动作）
  map2d.on("mousedown", (e) => {
    if (!state.isBoxMode && !state.selectBoxMode) return;
    dragStartLatLng = e.latlng;
    if (dragTempRect) {
      map2d.removeLayer(dragTempRect);
      dragTempRect = null;
    }
  });
  map2d.on("mousemove", (e) => {
    if ((!state.isBoxMode && !state.selectBoxMode) || !dragStartLatLng) return;
    const bounds = L.latLngBounds(dragStartLatLng, e.latlng);
    const boxColor = state.selectBoxMode ? "#f59e0b" : "#2563eb";
    if (dragTempRect) dragTempRect.setBounds(bounds);
    else dragTempRect = L.rectangle(bounds, { color: boxColor, weight: 2, dashArray: "5,5", fillOpacity: 0.14 }).addTo(map2d);
  });
  map2d.on("mouseup", (e) => {
    if ((!state.isBoxMode && !state.selectBoxMode) || !dragStartLatLng) return;
    const wasSelectBox = state.selectBoxMode;
    const bounds = L.latLngBounds(dragStartLatLng, e.latlng);
    dragStartLatLng = null;
    if (wasSelectBox) toggleSelectBoxMode(false);
    else toggleBoxMode(false);

    if (dragTempRect) {
      map2d.removeLayer(dragTempRect);
      dragTempRect = null;
    }
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();
    if (Math.abs(ne.lng - sw.lng) < 1e-6 || Math.abs(ne.lat - sw.lat) < 1e-6) return;

    if (wasSelectBox) {
      if (!e.originalEvent?.shiftKey) {
        state.batchSelectedCodes.clear();
      }
      state.items.forEach((item) => {
        const ll = toDisplayLatLng(item.longitude, item.latitude);
        if (bounds.contains(L.latLng(ll[0], ll[1]))) {
          state.batchSelectedCodes.add(item.record_code);
        }
      });
      renderBatchSelection();
      return;
    }

    const [minLon, minLat] = fromDisplayLatLng(sw.lat, sw.lng);
    const [maxLon, maxLat] = fromDisplayLatLng(ne.lat, ne.lng);
    ++spatialSeq;
    state.bbox = [minLon, minLat, maxLon, maxLat];
    state.polygon = null;
    state.spatialLabel = "地图框选范围";
    updateSpatialUI();
    runSearch(false);
  });

  // 若鼠标拖到地图容器外松开，及时结束框选状态防止卡死
  window.addEventListener("mouseup", () => {
    if ((!state.isBoxMode && !state.selectBoxMode) || !dragStartLatLng) return;
    dragStartLatLng = null;
    if (state.isBoxMode) toggleBoxMode(false);
    if (state.selectBoxMode) toggleSelectBoxMode(false);
    if (dragTempRect && map2d) {
      map2d.removeLayer(dragTempRect);
      dragTempRect = null;
    }
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (map2d && state.viewMode === "2d") map2d.invalidateSize();
      if (overviewMap && state.viewMode === "2d") {
        overviewMap.invalidateSize();
        syncOverviewBounds();
      }
    }, 100);
  });

  // 地图测量交互（底层统一按 WGS84 存储，支持切换底图不断点）
  map2d.on("click", (e) => {
    if (!state.measureMode) return;
    const [wLon, wLat] = fromDisplayLatLng(e.latlng.lat, e.latlng.lng);
    state.measurePoints.push([wLon, wLat]);
    renderMeasurement();
  });
  map2d.on("dblclick contextmenu", (e) => {
    if (!state.measureMode) return;
    L.DomEvent.preventDefault(e);
    setMeasureMode(null, false);
  });
}

function syncOverviewBounds() {
  if (!map2d || !overviewMap || !overviewRect) return;
  const b = map2d.getBounds();
  const sw = b.getSouthWest();
  const ne = b.getNorthEast();
  let gLon1, gLat1, gLon2, gLat2;
  if (isGcjBasemap()) {
    gLon1 = sw.lng;
    gLat1 = sw.lat;
    gLon2 = ne.lng;
    gLat2 = ne.lat;
  } else {
    [gLon1, gLat1] = wgs84ToGcj02(sw.lng, sw.lat);
    [gLon2, gLat2] = wgs84ToGcj02(ne.lng, ne.lat);
  }
  overviewRect.setBounds([[gLat1, gLon1], [gLat2, gLon2]]);
  const targetZoom = Math.max(9, Math.min(15, Math.round(map2d.getZoom()) - 4));
  overviewMap.setView([(gLat1 + gLat2) / 2, (gLon1 + gLon2) / 2], targetZoom, { animate: false });
}

function switchBasemap(target) {
  const prevBasemap = state.basemap;
  let wgsCenter = null;
  let prevZoom = 17;
  if (map2d) {
    const c = map2d.getCenter();
    prevZoom = map2d.getZoom();
    wgsCenter = fromDisplayLatLng(c.lat, c.lng, prevBasemap);
  }

  state.basemap = target;
  document.getElementById("btnBaseGaodeSat").classList.toggle("active", target === "gaode_sat");
  document.getElementById("btnBaseGaode").classList.toggle("active", target === "gaode");
  document.getElementById("btnBaseEsri").classList.toggle("active", target === "esri");
  if (!map2d) return;

  [esriLayer, gaodeLayer, gaodeSatLayer, gaodeSatLabelLayer].forEach((layer) => {
    if (layer && map2d.hasLayer(layer)) map2d.removeLayer(layer);
  });

  if (target === "gaode_sat") {
    gaodeSatLayer.addTo(map2d);
    gaodeSatLabelLayer.addTo(map2d);
  } else if (target === "gaode") {
    gaodeLayer.addTo(map2d);
  } else {
    esriLayer.addTo(map2d);
  }

  if (wgsCenter) {
    map2d.setView(toDisplayLatLng(wgsCenter[0], wgsCenter[1], target), prevZoom, { animate: false });
  }
  render2dFeatures(false);
  renderMeasurement();
  syncOverviewBounds();
}

function toggleBoxMode(forceState) {
  if (state.measureMode) setMeasureMode(null, true);
  if (state.selectBoxMode) toggleSelectBoxMode(false);
  if (state.selectClickMode) toggleSelectClickMode(false);
  state.isBoxMode = forceState !== undefined ? forceState : !state.isBoxMode;
  const stage = document.querySelector(".map-stage");
  const btn = document.getElementById("btnBoxSelect");
  stage.classList.toggle("box-mode", state.isBoxMode);
  btn.classList.toggle("active", state.isBoxMode);
  btn.textContent = state.isBoxMode ? "请在图上拖拽..." : "框选区域";
  if (map2d) {
    if (state.isBoxMode) map2d.dragging.disable();
    else map2d.dragging.enable();
  }
}

function toggleSelectBoxMode(forceState) {
  if (state.measureMode) setMeasureMode(null, true);
  if (state.isBoxMode) toggleBoxMode(false);
  if (state.selectClickMode) toggleSelectClickMode(false);
  state.selectBoxMode = forceState !== undefined ? forceState : !state.selectBoxMode;
  const stage = document.querySelector(".map-stage");
  const btn = document.getElementById("btnSelectBox");
  stage.classList.toggle("select-box-mode", state.selectBoxMode);
  btn.classList.toggle("active", state.selectBoxMode);
  btn.textContent = state.selectBoxMode ? "拖拽选点..." : "框选点位";
  if (map2d) {
    if (state.selectBoxMode) map2d.dragging.disable();
    else map2d.dragging.enable();
  }
}

function toggleSelectClickMode(forceState) {
  if (state.measureMode) setMeasureMode(null, true);
  if (state.isBoxMode) toggleBoxMode(false);
  if (state.selectBoxMode) toggleSelectBoxMode(false);
  state.selectClickMode = forceState !== undefined ? forceState : !state.selectClickMode;
  document.querySelector(".map-stage").classList.toggle("select-click-mode", state.selectClickMode);
  const btn = document.getElementById("btnSelectClick");
  btn.classList.toggle("active", state.selectClickMode);
  btn.textContent = state.selectClickMode ? "点选加减中" : "多选点";
}

function toggleBatchCode(recordCode, forceChecked = undefined) {
  if (!recordCode) return;
  const next = forceChecked !== undefined ? forceChecked : !state.batchSelectedCodes.has(recordCode);
  if (next) state.batchSelectedCodes.add(recordCode);
  else state.batchSelectedCodes.delete(recordCode);
  renderBatchSelection();
}

function renderBatchSelection() {
  const validSet = new Set();
  state.batchSelectedCodes.forEach((code) => {
    if (state.itemsByCode.has(code)) validSet.add(code);
  });
  state.batchSelectedCodes = validSet;

  // 1. 地图选中高亮外圈
  if (selectionLayerGroup) {
    selectionLayerGroup.clearLayers();
    validSet.forEach((code) => {
      const item = state.itemsByCode.get(code) || state.allItemsByCode.get(code);
      if (!item) return;
      const ll = toDisplayLatLng(item.longitude, item.latitude);
      L.circleMarker(ll, {
        renderer: canvasRenderer,
        radius: 10,
        color: "#f59e0b",
        weight: 2.6,
        opacity: 0.96,
        fillColor: "#fef3c7",
        fillOpacity: 0.22,
        interactive: false,
      }).addTo(selectionLayerGroup);
    });
  }

  // 2. 同步左侧列表复选框和底色
  document.querySelectorAll("#recordList .record-item").forEach((el) => {
    const code = el.dataset.code;
    const picked = validSet.has(code);
    el.classList.toggle("batch-picked", picked);
    const cb = el.querySelector(".rec-check");
    if (cb) cb.checked = picked;
  });

  // 3. 同步全选按钮文案与浮动批处理栏
  const allBtn = document.getElementById("btnListSelectAll");
  if (allBtn) {
    const visibleAllPicked = state.items.length > 0 && state.items.every((it) => validSet.has(it.record_code));
    allBtn.textContent = visibleAllPicked ? "取消全选" : "全选";
  }

  const bar = document.getElementById("batchActionBar");
  if (bar) {
    const cnt = validSet.size;
    bar.classList.toggle("hidden", cnt === 0);
    document.getElementById("batchCountText").textContent = `已选中 ${cnt} 个点位`;
  }
}

function setMeasureMode(mode, clearPoints = false) {
  if (state.isBoxMode && mode) toggleBoxMode(false);
  if (state.selectBoxMode && mode) toggleSelectBoxMode(false);
  if (state.selectClickMode && mode) toggleSelectClickMode(false);
  state.measureMode = mode;
  document.querySelector(".map-stage").classList.toggle("measure-mode", !!mode);
  document.getElementById("btnMeasureDist").classList.toggle("active", mode === "distance");
  document.getElementById("btnMeasureArea").classList.toggle("active", mode === "area");
  if (map2d) {
    if (mode) map2d.doubleClickZoom.disable();
    else map2d.doubleClickZoom.enable();
  }
  if (clearPoints) {
    state.measurePoints = [];
    if (measureLayerGroup) measureLayerGroup.clearLayers();
    document.getElementById("measureOutput").classList.add("hidden");
    document.getElementById("btnClearMeasure").classList.add("hidden");
  }
}

function renderMeasurement() {
  if (!measureLayerGroup) return;
  measureLayerGroup.clearLayers();
  const pts = state.measurePoints;
  if (!pts.length) return;

  const displayPts = pts.map((p) => toDisplayLatLng(p[0], p[1]));
  document.getElementById("btnClearMeasure").classList.remove("hidden");
  displayPts.forEach((p) => {
    L.circleMarker(p, {
      renderer: canvasRenderer,
      radius: 4,
      color: "#1d4ed8",
      fillColor: "#fff",
      fillOpacity: 1,
      weight: 2,
    }).addTo(measureLayerGroup);
  });

  const out = document.getElementById("measureOutput");
  out.classList.remove("hidden");

  if (state.measureMode === "distance") {
    if (displayPts.length > 1) {
      L.polyline(displayPts, { renderer: canvasRenderer, color: "#2563eb", weight: 3 }).addTo(measureLayerGroup);
    }
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += haversineMeters(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0]);
    }
    out.textContent = total >= 1000 ? `总长: ${(total / 1000).toFixed(3)} km（右键结束）` : `总长: ${total.toFixed(1)} m（右键结束）`;
  } else if (state.measureMode === "area") {
    if (displayPts.length >= 3) {
      L.polygon(displayPts, { renderer: canvasRenderer, color: "#7c3aed", weight: 2, fillOpacity: 0.2 }).addTo(measureLayerGroup);
      const area = ringAreaSqMeters(pts.map((p) => [p[1], p[0]]));
      out.textContent = area >= 10000 ? `面积: ${(area / 10000).toFixed(3)} 公顷（右键结束）` : `面积: ${area.toFixed(1)} m²（右键结束）`;
    } else {
      L.polyline(displayPts, { renderer: canvasRenderer, color: "#7c3aed", weight: 2, dashArray: "4,4" }).addTo(measureLayerGroup);
      out.textContent = `已选 ${pts.length} 点（至少 3 点计算面积）`;
    }
  }
}

function updateSpatialUI() {
  const chip = document.getElementById("bboxIndicator");
  const clearBtn = document.getElementById("btnClearSpatial");
  if (!state.bbox && !state.polygon) {
    chip.classList.add("hidden");
    clearBtn.classList.add("hidden");
    if (spatialOverlayGroup) spatialOverlayGroup.clearLayers();
    return;
  }
  if (state.polygon) {
    chip.textContent = `空间边界 (${state.spatialLabel || "多边形"} · ${state.polygon.length} 顶点)`;
  } else if (state.bbox) {
    const [x1, y1, x2, y2] = state.bbox;
    chip.textContent = `${state.spatialLabel || "空间框选"}: [${x1.toFixed(4)}, ${y1.toFixed(4)}] ~ [${x2.toFixed(4)}, ${y2.toFixed(4)}]`;
  }
  chip.classList.remove("hidden");
  clearBtn.classList.remove("hidden");
}

function renderTrackArrows() {
  if (!map2d || !arrowLayerGroup) return;
  arrowLayerGroup.clearLayers();
  if (!latestTrackGroups.length) return;

  latestTrackGroups.forEach(({ latlngs, isDim }) => {
    if (latlngs.length < 2) return;
    let distSinceArrow = 24;
    for (let i = 1; i < latlngs.length; i++) {
      const p1 = map2d.latLngToLayerPoint(latlngs[i - 1]);
      const p2 = map2d.latLngToLayerPoint(latlngs[i]);
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const segLen = Math.hypot(dx, dy);
      if (segLen < 14) continue;

      distSinceArrow += segLen;
      if (distSinceArrow < 48) continue;
      distSinceArrow = 0;

      const tip = L.point((p1.x + p2.x) * 0.5, (p1.y + p2.y) * 0.5);
      const ang = Math.atan2(dy, dx);
      const wing = 7.5;
      const left = L.point(tip.x + wing * Math.cos(ang + Math.PI * 0.8), tip.y + wing * Math.sin(ang + Math.PI * 0.8));
      const right = L.point(tip.x + wing * Math.cos(ang - Math.PI * 0.8), tip.y + wing * Math.sin(ang - Math.PI * 0.8));

      L.polyline(
        [map2d.layerPointToLatLng(left), map2d.layerPointToLatLng(tip), map2d.layerPointToLatLng(right)],
        {
          renderer: canvasRenderer,
          color: "#f0f9ff",
          weight: 2.0,
          opacity: 0.96,
          interactive: false,
        }
      ).addTo(arrowLayerGroup);
    }
  });
}

function render2dFeatures(fitView = false) {
  if (!map2d) return;
  spatialOverlayGroup.clearLayers();
  trackLayerGroup.clearLayers();
  if (arrowLayerGroup) arrowLayerGroup.clearLayers();
  markerLayerGroup.clearLayers();
  if (clusterLayerGroup) clusterLayerGroup.clearLayers();
  if (selectionLayerGroup) selectionLayerGroup.clearLayers();
  if (overviewTrackGroup) overviewTrackGroup.clearLayers();
  markersByCode.clear();
  latestTrackGroups = [];
  dronePulseMarker = null;
  lastHighlightedCode = null;

  if (state.polygon && state.polygon.length >= 3) {
    const polyLatLngs = state.polygon.map((p) => toDisplayLatLng(p[0], p[1]));
    L.polygon(polyLatLngs, { renderer: canvasRenderer, color: "#9333ea", weight: 2.5, fillOpacity: 0.1 }).addTo(spatialOverlayGroup);
  } else if (state.bbox) {
    const [x1, y1, x2, y2] = state.bbox;
    L.rectangle([toDisplayLatLng(x1, y1), toDisplayLatLng(x2, y2)], {
      renderer: canvasRenderer,
      color: "#2563eb",
      weight: 2,
      fillOpacity: 0.08,
    }).addTo(spatialOverlayGroup);
  }

  // 1. 独立完整航线图层：永远基于 /api/missions/tracks 绘制项目完整飞行路径（筛选条件下依然清晰完整，永不断裂）
  const trackBoundsPts = [];
  const tracks = state.missionTracks || [];
  tracks.forEach((trk) => {
    const rawPts = trk.points || [];
    if (!rawPts.length) return;
    if (rawPts.length === 1) {
      const ll = toDisplayLatLng(rawPts[0][0], rawPts[0][1]);
      trackBoundsPts.push(ll);
      if (overviewTrackGroup) {
        const [ovLon, ovLat] = wgs84ToGcj02(rawPts[0][0], rawPts[0][1]);
        L.circleMarker([ovLat, ovLon], { radius: 2.5, color: "#2563eb", fillOpacity: 0.85 }).addTo(overviewTrackGroup);
      }
      return;
    }

    const latlngs = rawPts.map((p) => {
      const ll = toDisplayLatLng(p[0], p[1]);
      trackBoundsPts.push(ll);
      return ll;
    });

    if (overviewTrackGroup) {
      const ovCoords = rawPts.map((p) => {
        const [ovLon, ovLat] = wgs84ToGcj02(p[0], p[1]);
        return [ovLat, ovLon];
      });
      L.polyline(ovCoords, { color: "#2563eb", weight: 2, opacity: 0.88 }).addTo(overviewTrackGroup);
    }

    if (!state.showFullTrack) return;

    latestTrackGroups.push({ latlngs, isDim: false });
    // 双描边高亮航线：深色衬底 + 亮蓝主航线，任何筛选或底图下都清晰可见
    L.polyline(latlngs, {
      renderer: canvasRenderer,
      color: "#0f172a",
      weight: 4.2,
      opacity: 0.52,
      interactive: false,
    }).addTo(trackLayerGroup);
    L.polyline(latlngs, {
      renderer: canvasRenderer,
      color: "#38bdf8",
      weight: 2.4,
      opacity: 0.92,
      interactive: false,
    }).addTo(trackLayerGroup);

    // 起点 / 终点航迹标记
    L.marker(latlngs[0], {
      interactive: false,
      icon: L.divIcon({
        className: "",
        html: '<div class="track-endpoint-badge track-start-badge">起</div>',
        iconSize: [20, 20],
        iconAnchor: [10, 10],
      }),
    }).addTo(trackLayerGroup);
    L.marker(latlngs[latlngs.length - 1], {
      interactive: false,
      icon: L.divIcon({
        className: "",
        html: '<div class="track-endpoint-badge track-end-badge">终</div>',
        iconSize: [20, 20],
        iconAnchor: [10, 10],
      }),
    }).addTo(trackLayerGroup);
  });

  const contextItems = state.allItems.length ? state.allItems : state.items;
  if (!contextItems.length && !state.items.length && !trackBoundsPts.length) {
    renderBatchSelection();
    syncOverviewBounds();
    return;
  }

  // 2. 筛选模式下先绘制未命中背景点（半透明淡色），保留点位分布语境
  const allBoundsPts = [];
  if (state.isFiltered) {
    contextItems.forEach((item) => {
      const latlng = toDisplayLatLng(item.longitude, item.latitude);
      allBoundsPts.push(latlng);
      if (state.matchedCodeSet.has(item.record_code)) return;
      const dimMarker = L.circleMarker(latlng, {
        renderer: canvasRenderer,
        radius: 3.6,
        color: "#cbd5e1",
        weight: 0.8,
        opacity: 0.38,
        fillColor: "#94a3b8",
        fillOpacity: 0.22,
      }).addTo(markerLayerGroup);
      dimMarker.bindTooltip(
        `<span style="color:#94a3b8">[未命中筛选]</span> ${escapeHtml(item.record_code)}<br>${escapeHtml(item.file_name)} · ${item.relative_altitude}m`
      );
      dimMarker.on("click", () => {
        if (state.measureMode || state.isBoxMode || state.selectBoxMode) return;
        selectRecord(item.record_code, false);
      });
      markersByCode.set(item.record_code, dimMarker);
    });
  }

  // 3. 最上层高亮绘制命中筛选点（支持 MarkerCluster 大规模点聚合或高精度 Canvas 绘制）
  const useCluster = Boolean(state.clusterEnabled && clusterLayerGroup && !state.selectClickMode);
  const targetPointGroup = useCluster ? clusterLayerGroup : markerLayerGroup;
  const boundsPts = [];
  state.items.forEach((item, idx) => {
    const latlng = toDisplayLatLng(item.longitude, item.latitude);
    boundsPts.push(latlng);
    if (!state.isFiltered) allBoundsPts.push(latlng);

    const isSelected = item.record_code === state.selectedCode;
    if (isSelected) lastHighlightedCode = item.record_code;

    const marker = useCluster
      ? L.marker(latlng, {
          icon: L.divIcon({
            className: "",
            html: `<div style="width:${isSelected ? 16 : 11}px;height:${isSelected ? 16 : 11}px;border-radius:50%;background:${getPointColor(item, isSelected)};border:${isSelected ? 2.5 : 1.5}px solid ${isSelected ? "#fde047" : "#fff"};box-shadow:0 1px 4px rgba(0,0,0,0.45);"></div>`,
            iconSize: [isSelected ? 16 : 11, isSelected ? 16 : 11],
            iconAnchor: [isSelected ? 8 : 5.5, isSelected ? 8 : 5.5],
          }),
        }).addTo(targetPointGroup)
      : L.circleMarker(latlng, {
          renderer: canvasRenderer,
          radius: isSelected ? 8.5 : state.isFiltered ? 6 : 5,
          color: isSelected ? "#fde047" : "#ffffff",
          weight: isSelected ? 2.5 : state.isFiltered ? 1.6 : 1.2,
          fillColor: getPointColor(item, isSelected),
          fillOpacity: isSelected ? 1 : state.isFiltered ? 0.96 : 0.88,
        }).addTo(targetPointGroup);

    const typeCn = item.data_type === "ortho_photo" ? "正射" : item.data_type === "oblique_photo" ? "倾斜" : "视频";
    const projLabel = item.area_name || item.mission_name || "独立数据";
    marker.bindTooltip(
      `#${idx + 1} · <b>${escapeHtml(item.record_code)}</b><br>${escapeHtml(item.file_name)}<br>${escapeHtml(projLabel)} · ${typeCn} · ${item.relative_altitude}m`
    );
    marker.on("click", () => {
      if (state.measureMode || state.isBoxMode || state.selectBoxMode) return;
      if (state.selectClickMode) {
        toggleBatchCode(item.record_code);
        return;
      }
      selectRecord(item.record_code, false);
    });
    markersByCode.set(item.record_code, marker);
  });

  if (lastHighlightedCode && markersByCode.has(lastHighlightedCode)) {
    const hl = markersByCode.get(lastHighlightedCode);
    if (typeof hl.bringToFront === "function") hl.bringToFront();
  }

  if (state.showFullTrack) renderTrackArrows();
  renderBatchSelection();

  const fitTargets = trackBoundsPts.length && state.isFiltered
    ? trackBoundsPts
    : boundsPts.length
      ? boundsPts
      : trackBoundsPts.length
        ? trackBoundsPts
        : allBoundsPts;
  if (fitView && fitTargets.length) {
    map2d.fitBounds(fitTargets, { padding: [36, 36], maxZoom: 18 });
  }
  syncOverviewBounds();
}

function locateAllFeatures() {
  if (state.viewMode === "3d_scene") {
    scene3dCtrl?.resetCamera();
    return;
  }
  if (state.viewMode === "3d_tiles") {
    tiles3dCtrl?.flyToTileset();
    return;
  }
  if (state.viewMode === "3d") {
    document.getElementById("btnReset3d").click();
    return;
  }
  if (!map2d) return;
  stopFlightPlayback();
  const trackPts = [];
  (state.missionTracks || []).forEach((trk) => {
    (trk.points || []).forEach((p) => trackPts.push(toDisplayLatLng(p[0], p[1])));
  });
  const pts = trackPts.length
    ? trackPts
    : state.items.map((item) => toDisplayLatLng(item.longitude, item.latitude));
  if (pts.length) {
    map2d.fitBounds(pts, { padding: [36, 36], maxZoom: 18 });
    return;
  }
  if (state.polygon && state.polygon.length >= 3) {
    map2d.fitBounds(state.polygon.map((p) => toDisplayLatLng(p[0], p[1])), { padding: [36, 36], maxZoom: 18 });
    return;
  }
  if (state.bbox) {
    const [x1, y1, x2, y2] = state.bbox;
    map2d.fitBounds([toDisplayLatLng(x1, y1), toDisplayLatLng(x2, y2)], { padding: [36, 36], maxZoom: 18 });
    return;
  }
  map2d.setView(toDisplayLatLng(112.8502, 27.8855), 17);
}

function locateSelectedRecord() {
  const item = state.itemsByCode.get(state.selectedCode) || state.allItemsByCode.get(state.selectedCode);
  if (state.selectedCode && item) {
    if (state.viewMode !== "2d") document.getElementById("btnView2d").click();
    const ll = toDisplayLatLng(item.longitude, item.latitude);
    map2d.stop();
    map2d.flyTo(ll, Math.max(map2d.getZoom(), 18), { duration: 0.35 });
    return;
  }
  locateAllFeatures();
}

function update2dSelectionIncremental(prevCode, nextCode, navMode = false) {
  if (!map2d) return;
  if (state.clusterEnabled && clusterLayerGroup) {
    render2dFeatures(false);
    const nextItem = state.itemsByCode.get(nextCode);
    if (nextItem && navMode) {
      const ll = toDisplayLatLng(nextItem.longitude, nextItem.latitude);
      map2d.stop();
      map2d.flyTo(ll, Math.max(map2d.getZoom(), 18), { duration: 0.35 });
    }
    return;
  }
  if (prevCode && markersByCode.has(prevCode)) {
    const prevItem = state.itemsByCode.get(prevCode);
    const prevMarker = markersByCode.get(prevCode);
    if (prevItem && typeof prevMarker.setStyle === "function") {
      prevMarker.setStyle({
        radius: state.isFiltered ? 6 : 5,
        color: "#ffffff",
        weight: state.isFiltered ? 1.6 : 1.2,
        fillColor: getPointColor(prevItem, false),
        fillOpacity: state.isFiltered ? 0.96 : 0.88,
      });
    }
  }
  if (nextCode && markersByCode.has(nextCode)) {
    const nextItem = state.itemsByCode.get(nextCode);
    const nextMarker = markersByCode.get(nextCode);
    if (nextItem && typeof nextMarker.setStyle === "function") {
      nextMarker.setStyle({
        radius: 8.5,
        color: "#fde047",
        weight: 2.5,
        fillColor: getPointColor(nextItem, true),
        fillOpacity: 1,
      });
      if (typeof nextMarker.bringToFront === "function") nextMarker.bringToFront();
      const ll = toDisplayLatLng(nextItem.longitude, nextItem.latitude);
      if (navMode === "follow") {
        const innerBounds = map2d.getBounds().pad(-0.15);
        if (!innerBounds.contains(ll) || map2d.getZoom() < 16) {
          map2d.panTo(ll, { animate: true, duration: 0.18 });
        }
      } else if (navMode) {
        map2d.stop();
        map2d.flyTo(ll, Math.max(map2d.getZoom(), 18), { duration: 0.35 });
      }
    }
  }
  lastHighlightedCode = nextCode;
}

// ============================================================================
// 3D 时空立方体（纯 Canvas 3D 引擎，支持拖拽旋转/缩放/Z轴切换/点击拾取）
// ============================================================================
const cam3d = {
  yaw: 0.72,
  pitch: 0.45,
  zoom: 1.0,
  dragging: false,
  moved: false,
  lastX: 0,
  lastY: 0,
  projectedPts: [],
};

function init3dCanvas() {
  const canvas = document.getElementById("canvas3d");
  const tooltip = document.getElementById("tooltip3d");

  canvas.addEventListener("mousedown", (e) => {
    cam3d.dragging = true;
    cam3d.moved = false;
    cam3d.lastX = e.clientX;
    cam3d.lastY = e.clientY;
  });

  window.addEventListener("mouseup", (e) => {
    if (!cam3d.dragging) return;
    cam3d.dragging = false;
    if (!cam3d.moved && state.viewMode === "3d") {
      const hit = findNearest3dPoint(e.clientX, e.clientY);
      if (hit) selectRecord(hit.item.record_code, false);
    }
  });

  window.addEventListener("mousemove", (e) => {
    if (state.viewMode !== "3d") return;
    if (cam3d.dragging) {
      const dx = e.clientX - cam3d.lastX;
      const dy = e.clientY - cam3d.lastY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) cam3d.moved = true;
      cam3d.yaw += dx * 0.008;
      cam3d.pitch = Math.max(-1.2, Math.min(1.4, cam3d.pitch + dy * 0.008));
      cam3d.lastX = e.clientX;
      cam3d.lastY = e.clientY;
      render3dCube();
    } else {
      const hit = findNearest3dPoint(e.clientX, e.clientY);
      if (hit) {
        const rect = canvas.getBoundingClientRect();
        tooltip.classList.remove("hidden");
        tooltip.style.left = `${e.clientX - rect.left + 12}px`;
        tooltip.style.top = `${e.clientY - rect.top + 12}px`;
        tooltip.innerHTML = `<b>${escapeHtml(hit.item.record_code)}</b><br>${escapeHtml(hit.item.capture_time)}<br>相对高度: ${escapeHtml(hit.item.relative_altitude)}m`;
      } else {
        tooltip.classList.add("hidden");
      }
    }
  });

  canvas.addEventListener(
    "wheel",
    (e) => {
      if (state.viewMode !== "3d") return;
      e.preventDefault();
      cam3d.zoom = Math.max(0.5, Math.min(2.8, cam3d.zoom * (e.deltaY < 0 ? 1.1 : 0.9)));
      render3dCube();
    },
    { passive: false }
  );

  window.addEventListener("resize", () => {
    if (state.viewMode === "3d") render3dCube();
    if (state.viewMode === "3d_scene") scene3dCtrl?.resize();
    if (state.viewMode === "3d_tiles") tiles3dCtrl?.resize();
  });
}

function findNearest3dPoint(clientX, clientY) {
  const canvas = document.getElementById("canvas3d");
  const rect = canvas.getBoundingClientRect();
  const mx = clientX - rect.left;
  const my = clientY - rect.top;
  let best = null;
  let bestDist = 14;
  for (const p of cam3d.projectedPts) {
    const d = Math.hypot(p.sx - mx, p.sy - my);
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return best;
}

function project3d(nx, ny, nz, w, h) {
  const cosY = Math.cos(cam3d.yaw), sinY = Math.sin(cam3d.yaw);
  const cosP = Math.cos(cam3d.pitch), sinP = Math.sin(cam3d.pitch);
  const x1 = nx * cosY - ny * sinY;
  const y1 = nx * sinY + ny * cosY;
  const y2 = y1 * cosP - nz * sinP;
  const z2 = y1 * sinP + nz * cosP;
  const scale = Math.min(w, h) * 0.42 * cam3d.zoom;
  const persp = 3.2 / (3.2 - y2 * 0.6);
  return { sx: w / 2 + x1 * scale * persp, sy: h / 2 - z2 * scale * persp, depth: y2 };
}

const groundTileCache = new Map();

function lonLatToTileFloat(lon, lat, z) {
  const n = Math.pow(2, z);
  const x = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return [x, y];
}

function getOrLoad3dGroundCanvas(minLon, minLat, maxLon, maxLat) {
  if (!state.show3dBasemap) return null;
  const [gMinLon, gMinLat] = wgs84ToGcj02(minLon, minLat);
  const [gMaxLon, gMaxLat] = wgs84ToGcj02(maxLon, maxLat);
  // 与 3D 点云 [-0.9, 0.9] 映射比例严格对齐（外扩 1/18 = 5.56% 使地面贴图与空中点云零比例偏移）
  const padLon = Math.max(0.0002, (gMaxLon - gMinLon) / 18);
  const padLat = Math.max(0.0002, (gMaxLat - gMinLat) / 18);
  const loLon = gMinLon - padLon;
  const hiLon = gMaxLon + padLon;
  const loLat = gMinLat - padLat;
  const hiLat = gMaxLat + padLat;

  let chosenZ = 15;
  for (let z = 18; z >= 12; z--) {
    const [tx1, ty1] = lonLatToTileFloat(loLon, hiLat, z);
    const [tx2, ty2] = lonLatToTileFloat(hiLon, loLat, z);
    if (Math.floor(tx2) - Math.floor(tx1) + 1 <= 4 && Math.floor(ty2) - Math.floor(ty1) + 1 <= 4) {
      chosenZ = z;
      break;
    }
  }

  const [fx1, fy1] = lonLatToTileFloat(loLon, hiLat, chosenZ);
  const [fx2, fy2] = lonLatToTileFloat(hiLon, loLat, chosenZ);
  const xMin = Math.floor(fx1), xMax = Math.floor(fx2);
  const yMin = Math.floor(fy1), yMax = Math.floor(fy2);
  const key = `${chosenZ}:${xMin}:${yMin}:${xMax}:${yMax}`;

  if (groundTileCache.has(key)) {
    const entry = groundTileCache.get(key);
    return entry.status === "ready" ? entry : null;
  }

  const cols = xMax - xMin + 1;
  const rows = yMax - yMin + 1;
  const stitch = document.createElement("canvas");
  stitch.width = cols * 256;
  stitch.height = rows * 256;
  const sctx = stitch.getContext("2d");

  const entry = {
    status: "loading",
    canvas: null,
    uMin: (fx1 - xMin) / cols,
    uMax: (fx2 - xMin) / cols,
    vMin: (fy1 - yMin) / rows,
    vMax: (fy2 - yMin) / rows,
  };
  groundTileCache.set(key, entry);

  let remaining = cols * rows;
  let loadedAny = false;
  for (let tx = xMin; tx <= xMax; tx++) {
    for (let ty = yMin; ty <= yMax; ty++) {
      const img = new Image();
      img.crossOrigin = "anonymous";
      const gx = tx - xMin;
      const gy = ty - yMin;
      const finalizeGround = () => {
        if (!loadedAny) {
          entry.status = "error";
          return;
        }
        const cropped = document.createElement("canvas");
        cropped.width = 512;
        cropped.height = 512;
        const cctx = cropped.getContext("2d");
        const sx = entry.uMin * stitch.width;
        const sy = entry.vMin * stitch.height;
        const sw = Math.max(1, (entry.uMax - entry.uMin) * stitch.width);
        const sh = Math.max(1, (entry.vMax - entry.vMin) * stitch.height);
        cctx.drawImage(stitch, sx, sy, sw, sh, 0, 0, 512, 512);
        entry.canvas = cropped;
        entry.status = "ready";
        if (state.viewMode === "3d") render3dCube();
      };
      img.onload = () => {
        loadedAny = true;
        sctx.drawImage(img, gx * 256, gy * 256);
        remaining -= 1;
        if (remaining === 0) finalizeGround();
      };
      img.onerror = () => {
        remaining -= 1;
        if (remaining === 0) finalizeGround();
      };
      const sub = ((tx + ty) % 4) + 1;
      img.src = `https://webst0${sub}.is.autonavi.com/appmaptile?style=6&x=${tx}&y=${ty}&z=${chosenZ}`;
    }
  }
  return null;
}

function drawTexturedTriangle(ctx, img, x0, y0, u0, v0, x1, y1, u1, v1, x2, y2, u2, v2) {
  const denom = u0 * (v1 - v2) - v0 * (u1 - u2) + (u1 * v2 - u2 * v1);
  if (Math.abs(denom) < 1e-6) return;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.closePath();
  ctx.clip();

  const a = (x0 * (v1 - v2) + x1 * (v2 - v0) + x2 * (v0 - v1)) / denom;
  const b = (y0 * (v1 - v2) + y1 * (v2 - v0) + y2 * (v0 - v1)) / denom;
  const c = (x0 * (u2 - u1) + x1 * (u0 - u2) + x2 * (u1 - u0)) / denom;
  const d = (y0 * (u2 - u1) + y1 * (u0 - u2) + y2 * (u1 - u0)) / denom;
  const e = (x0 * (u1 * v2 - u2 * v1) + x1 * (u2 * v0 - u0 * v2) + x2 * (u0 * v1 - u1 * v0)) / denom;
  const f = (y0 * (u1 * v2 - u2 * v1) + y1 * (u2 * v0 - u0 * v2) + y2 * (u0 * v1 - u1 * v0)) / denom;
  ctx.transform(a, b, c, d, e, f);
  ctx.drawImage(img, 0, 0);
  ctx.restore();
}

function render3dCube() {
  const canvas = document.getElementById("canvas3d");
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;

  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);

  const corners = [
    [-1, -1, -0.7], [1, -1, -0.7], [1, 1, -0.7], [-1, 1, -0.7],
    [-1, -1, 0.7],  [1, -1, 0.7],  [1, 1, 0.7],  [-1, 1, 0.7],
  ];
  const edges = [
    [0, 1], [1, 2], [2, 3], [3, 0],
    [4, 5], [5, 6], [6, 7], [7, 4],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  const projCorners = corners.map((c) => project3d(c[0], c[1], c[2], w, h));

  const contextItems = state.allItems.length ? state.allItems : state.items;
  const trackList = state.missionTracks || [];
  const hasAnyTrackPts = trackList.some((t) => (t.points || []).length > 0);
  if (!contextItems.length && !state.items.length && !hasAnyTrackPts) {
    ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
    ctx.lineWidth = 1;
    edges.forEach(([a, b]) => {
      ctx.beginPath();
      ctx.moveTo(projCorners[a].sx, projCorners[a].sy);
      ctx.lineTo(projCorners[b].sx, projCorners[b].sy);
      ctx.stroke();
    });
    ctx.fillStyle = "#94a3b8";
    ctx.font = "14px sans-serif";
    ctx.fillText("当前筛选条件下暂无数据", w / 2 - 80, h / 2);
    cam3d.projectedPts = [];
    return;
  }

  const refItems = contextItems.length ? contextItems : state.items;
  const lons = refItems.map((d) => d.longitude);
  const lats = refItems.map((d) => d.latitude);
  const alts = refItems.map((d) => d.relative_altitude);
  const times = refItems.map((d) => Date.parse(d.capture_time.replace(" ", "T")) || 0);
  trackList.forEach((trk) => {
    (trk.points || []).forEach((p) => {
      lons.push(p[0]);
      lats.push(p[1]);
      alts.push(p[2]);
      times.push(Date.parse(String(p[3]).replace(" ", "T")) || 0);
    });
  });

  const minLon = Math.min(...lons), maxLon = Math.max(...lons);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);
  const minAlt = Math.min(...alts), maxAlt = Math.max(...alts);
  const minTime = Math.min(...times), maxTime = Math.max(...times);

  // 1. 先绘制立方体底面卫星影像贴图或网格，再叠加上层航线与点云
  const groundEntry = getOrLoad3dGroundCanvas(minLon, minLat, maxLon, maxLat);
  if (groundEntry && groundEntry.canvas) {
    const tex = groundEntry.canvas;
    const tw = tex.width;
    const th = tex.height;
    const steps = 4;
    ctx.save();
    ctx.globalAlpha = 0.72;
    for (let ix = 0; ix < steps; ix++) {
      for (let iy = 0; iy < steps; iy++) {
        const fx0 = ix / steps, fx1 = (ix + 1) / steps;
        const fy0 = iy / steps, fy1 = (iy + 1) / steps;
        const nx0 = -1 + fx0 * 2, nx1 = -1 + fx1 * 2;
        const ny0 = -1 + fy0 * 2, ny1 = -1 + fy1 * 2;
        const p00 = project3d(nx0, ny0, -0.7, w, h);
        const p10 = project3d(nx1, ny0, -0.7, w, h);
        const p11 = project3d(nx1, ny1, -0.7, w, h);
        const p01 = project3d(nx0, ny1, -0.7, w, h);
        const u0 = fx0 * tw, u1 = fx1 * tw;
        const v0 = (1 - fy0) * th, v1 = (1 - fy1) * th;
        drawTexturedTriangle(ctx, tex, p00.sx, p00.sy, u0, v0, p10.sx, p10.sy, u1, v0, p11.sx, p11.sy, u1, v1);
        drawTexturedTriangle(ctx, tex, p00.sx, p00.sy, u0, v0, p11.sx, p11.sy, u1, v1, p01.sx, p01.sy, u0, v1);
      }
    }
    ctx.restore();
  } else {
    // 网格底面兜底
    ctx.strokeStyle = "rgba(56, 189, 248, 0.16)";
    ctx.lineWidth = 1;
    for (let g = -1; g <= 1.001; g += 0.5) {
      const a = project3d(g, -1, -0.7, w, h), b = project3d(g, 1, -0.7, w, h);
      ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy); ctx.stroke();
      const c = project3d(-1, g, -0.7, w, h), d = project3d(1, g, -0.7, w, h);
      ctx.beginPath(); ctx.moveTo(c.sx, c.sy); ctx.lineTo(d.sx, d.sy); ctx.stroke();
    }
  }

  ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
  ctx.lineWidth = 1;
  edges.forEach(([a, b]) => {
    ctx.beginPath();
    ctx.moveTo(projCorners[a].sx, projCorners[a].sy);
    ctx.lineTo(projCorners[b].sx, projCorners[b].sy);
    ctx.stroke();
  });

  const norm = (val, lo, hi) => (hi - lo < 1e-9 ? 0 : ((val - lo) / (hi - lo)) * 1.8 - 0.9);
  const normZ = (val, lo, hi) => (hi - lo < 1e-9 ? 0 : ((val - lo) / (hi - lo)) * 1.2 - 0.6);

  ctx.fillStyle = "#93c5fd";
  ctx.font = "11px sans-serif";
  ctx.fillText(`经度 X: ${minLon.toFixed(4)} ~ ${maxLon.toFixed(4)}`, projCorners[1].sx - 60, projCorners[1].sy + 16);
  ctx.fillText(`纬度 Y: ${minLat.toFixed(4)} ~ ${maxLat.toFixed(4)}`, projCorners[3].sx - 40, projCorners[3].sy + 16);
  const tStart = refItems.length
    ? refItems[0].capture_time.slice(0, 19)
    : new Date(minTime).toISOString().replace("T", " ").slice(0, 19);
  const tEnd = refItems.length
    ? refItems[refItems.length - 1].capture_time.slice(0, 19)
    : new Date(maxTime).toISOString().replace("T", " ").slice(0, 19);
  const sameDay = tStart.slice(0, 10) === tEnd.slice(0, 10);
  const zLabel =
    state.zMode3d === "alt"
      ? `航高 Z: ${minAlt.toFixed(1)}m ~ ${maxAlt.toFixed(1)}m`
      : sameDay
        ? `时间 Z (${tStart.slice(5, 10)}): ${tStart.slice(11, 19)} ~ ${tEnd.slice(11, 19)}`
        : `时间 Z: ${tStart.slice(0, 16)} ~ ${tEnd.slice(0, 16)}`;
  ctx.fillText(zLabel, projCorners[4].sx - 30, projCorners[4].sy - 10);

  const pts = refItems.map((item, idx) => {
    const nx = norm(item.longitude, minLon, maxLon);
    const ny = norm(item.latitude, minLat, maxLat);
    const nz = state.zMode3d === "alt" ? normZ(item.relative_altitude, minAlt, maxAlt) : normZ(times[idx], minTime, maxTime);
    const p = project3d(nx, ny, nz, w, h);
    const groundP = project3d(nx, ny, -0.7, w, h);
    const matched = !state.isFiltered || state.matchedCodeSet.has(item.record_code);
    return { item, nx, ny, nz, groundP, matched, ...p };
  });

  // 3D 完整真实航线（来自独立 /api/missions/tracks，筛选期间依然保持完整连续）
  if (state.showFullTrack && trackList.length) {
    ctx.strokeStyle = "rgba(56, 189, 248, 0.72)";
    ctx.lineWidth = 1.8;
    trackList.forEach((trk) => {
      const rpts = trk.points || [];
      if (rpts.length < 2) return;
      ctx.beginPath();
      rpts.forEach((tp, idx) => {
        const nx = norm(tp[0], minLon, maxLon);
        const ny = norm(tp[1], minLat, maxLat);
        const tMs = Date.parse(String(tp[3]).replace(" ", "T")) || 0;
        const nz = state.zMode3d === "alt" ? normZ(tp[2], minAlt, maxAlt) : normZ(tMs, minTime, maxTime);
        const p = project3d(nx, ny, nz, w, h);
        if (idx === 0) ctx.moveTo(p.sx, p.sy);
        else ctx.lineTo(p.sx, p.sy);
      });
      ctx.stroke();
    });
  }

  const sorted = [...pts].sort((a, b) => a.depth - b.depth);
  sorted.forEach((p) => {
    const isSel = p.item.record_code === state.selectedCode;
    if (isSel) {
      // 选中点到地面卫星影像的高程垂直投影引导线
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = "rgba(253, 224, 71, 0.85)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(p.sx, p.sy);
      ctx.lineTo(p.groundP.sx, p.groundP.sy);
      ctx.stroke();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(p.groundP.sx, p.groundP.sy, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = "#fde047";
      ctx.fill();
    }

    ctx.save();
    ctx.globalAlpha = isSel ? 1 : p.matched ? 0.95 : 0.22;
    ctx.beginPath();
    ctx.arc(p.sx, p.sy, isSel ? 7.5 : p.matched ? 4.4 : 3.0, 0, Math.PI * 2);
    ctx.fillStyle = p.matched || isSel ? getPointColor(p.item, isSel) : "#94a3b8";
    ctx.fill();
    ctx.lineWidth = isSel ? 2.4 : 1;
    ctx.strokeStyle = isSel ? "#fde047" : "#ffffff";
    ctx.stroke();
    ctx.restore();
  });

  cam3d.projectedPts = pts;
}

// ============================================================================
// 检索、列表、巡飞回放、统计图表与详情联动
// ============================================================================
function buildSearchFilters() {
  const filters = {};
  const st = document.getElementById("fStartTime").value;
  const et = document.getElementById("fEndTime").value;
  const minAlt = document.getElementById("fMinAlt").value;
  const maxAlt = document.getElementById("fMaxAlt").value;
  const dtype = document.getElementById("fDataType").value;
  const devId = document.getElementById("fDeviceId").value;
  const misId = document.getElementById("fMissionId").value;
  const kw = document.getElementById("fKeyword").value.trim();

  if (st) filters.start_time = st;
  if (et) filters.end_time = et;
  if (minAlt !== "") filters.min_altitude = Number(minAlt);
  if (maxAlt !== "") filters.max_altitude = Number(maxAlt);
  if (dtype && dtype !== "all") filters.data_type = dtype;
  if (devId && devId !== "all") filters.device_id = Number(devId);
  if (misId && misId !== "all") filters.mission_id = Number(misId);
  if (kw) filters.keyword = kw;
  if (state.bbox) filters.bbox = state.bbox;
  if (state.polygon) filters.polygon = state.polygon;
  return filters;
}

function hasActiveContentFilters() {
  return Boolean(
    document.getElementById("fStartTime").value ||
      document.getElementById("fEndTime").value ||
      document.getElementById("fMinAlt").value !== "" ||
      document.getElementById("fMaxAlt").value !== "" ||
      document.getElementById("fDataType").value !== "all" ||
      document.getElementById("fDeviceId").value !== "all" ||
      document.getElementById("fKeyword").value.trim() ||
      state.bbox ||
      state.polygon
  );
}

let searchSeq = 0;
let workspaceSeq = 0;
let spatialSeq = 0;

async function runSearch(fitView = true, { refreshDetail = false } = {}) {
  const seq = ++searchSeq;
  stopFlightPlayback();
  closeEditModal();
  const filters = buildSearchFilters();
  const key = JSON.stringify(filters);
  const selected = state.selectedCode;
  const changingScope = state.appliedSearchKey !== key;
  const hint = document.getElementById("listCountHint");
  state.searchPending = true;
  hint.textContent = "正在检索…";
  if (changingScope) {
    const oldMission = state.appliedSearchKey ? JSON.parse(state.appliedSearchKey).mission_id : undefined;
    if (oldMission !== filters.mission_id) state.batchSelectedCodes.clear();
    clearSelection();
    state.items = [];
    state.allItems = [];
    state.missionTracks = [];
    state.itemsByCode = new Map();
    state.allItemsByCode = new Map();
    state.matchedCodeSet = new Set();
    state.statsData = null;
    state.isFiltered = false;
    document.getElementById("statsModal").classList.add("hidden");
    document.getElementById("filterHighlightBadge")?.classList.add("hidden");
    for (const id of ["kpiTotal", "kpiOrtho", "kpiOblique", "kpiTrackLen"]) {
      document.getElementById(id).textContent = "—";
    }
    renderRecordList();
    renderBatchSelection();
    render2dFeatures(false);
    if (state.viewMode === "3d") render3dCube();
  }
  const filtered = hasActiveContentFilters();
  const misId = document.getElementById("fMissionId").value;
  const ctxFilters = misId && misId !== "all" ? { mission_id: Number(misId) } : {};
  const trackUrl =
    misId && misId !== "all"
      ? `/api/missions/tracks?mission_id=${encodeURIComponent(misId)}`
      : "/api/missions/tracks";

  const reqs = [
    apiFetch("/api/inspections/search", { method: "POST", jsonBody: filters }),
    apiFetch("/api/stats", { method: "POST", jsonBody: filters }),
    apiFetch(trackUrl),
  ];
  if (filtered) {
    reqs.push(apiFetch("/api/inspections/search", { method: "POST", jsonBody: ctxFilters }));
  }

  let results;
  try {
    results = await Promise.all(reqs);
  } catch (err) {
    if (seq !== searchSeq) return;
    state.searchPending = false;
    hint.textContent = "检索失败：" + err.message;
    return;
  }
  if (seq !== searchSeq) return;
  state.searchPending = false;
  state.appliedSearchKey = key;
  const searchRes = results[0];
  const statsRes = results[1];
  const tracksRes = results[2];
  const ctxRes = filtered ? results[3] : searchRes;

  state.isFiltered = filtered;
  state.items = searchRes.items || [];
  state.allItems = ctxRes.items || state.items;
  state.missionTracks = tracksRes || [];
  state.itemsByCode = new Map(state.items.map((x) => [x.record_code, x]));
  state.allItemsByCode = new Map(state.allItems.map((x) => [x.record_code, x]));
  state.matchedCodeSet = new Set(state.items.map((x) => x.record_code));
  state.statsData = statsRes;

  const badgeEl = document.getElementById("filterHighlightBadge");
  if (badgeEl) badgeEl.classList.toggle("hidden", !state.isFiltered);

  const s = statsRes.summary || {};
  document.getElementById("kpiTotal").textContent = s.total ?? state.items.length;
  document.getElementById("kpiOrtho").textContent = s.ortho_count ?? 0;
  document.getElementById("kpiOblique").textContent = s.oblique_count ?? 0;
  document.getElementById("kpiTrackLen").textContent = `${Number(s.track_length_km || 0).toFixed(2)}km`;
  document.getElementById("listCountHint").textContent = state.isFiltered
    ? `命中 ${state.items.length} / 总 ${state.allItems.length} 条`
    : `${state.items.length} 条`;

  // 更新图例与激活态
  renderMapLegend();

  // 更新巡飞滑块
  const slider = document.getElementById("flightSlider");
  slider.max = Math.max(0, state.items.length - 1);
  slider.value = 0;
  updatePlaybackLabel();

  renderRecordList();
  renderBatchSelection();
  render2dFeatures(fitView);
  if (state.viewMode === "3d") render3dCube();
  if (state.viewMode === "3d_scene") scene3dCtrl?.syncOverlays();
  if (state.viewMode === "3d_tiles") tiles3dCtrl?.syncOverlays();
  if (!document.getElementById("statsModal").classList.contains("hidden")) renderStatsModal();

  if (state.items.length) {
    const keep = !changingScope ? state.selectedCode : selected;
    const next = state.itemsByCode.has(keep) ? keep : state.items[0].record_code;
    renderBatchSelection();
    if (next !== state.selectedCode || !state.selectedDetail || refreshDetail) {
      await selectRecord(next, false);
    } else {
      updateListSelectionIncremental(next);
      updatePlaybackLabel();
    }
  } else {
    clearSelection();
    renderBatchSelection();
  }
}

function renderRecordList() {
  const container = document.getElementById("recordList");
  if (!state.items.length) {
    const msg = state.searchPending ? "正在检索巡检记录..." : "未检索到符合条件的巡检记录";
    container.innerHTML = `<div class="muted" style="padding:18px;text-align:center;">${msg}</div>`;
    return;
  }
  const html = state.items
    .map((item) => {
      const isSel = item.record_code === state.selectedCode;
      const isPicked = state.batchSelectedCodes.has(item.record_code);
      const badgeCls =
        item.data_type === "ortho_photo" ? "badge-ortho" : item.data_type === "oblique_photo" ? "badge-oblique" : "badge-video";
      const badgeTxt = item.data_type === "ortho_photo" ? "正射" : item.data_type === "oblique_photo" ? "倾斜" : "视频";
      const areaTag = item.mission_name || item.area_name || "独立数据";
      return `
        <div class="record-item ${isSel ? "active" : ""} ${isPicked ? "batch-picked" : ""}" data-code="${escapeHtml(item.record_code)}">
          <div class="rec-top">
            <div class="rec-top-left">
              <input type="checkbox" class="rec-check" data-check-code="${escapeHtml(item.record_code)}" ${isPicked ? "checked" : ""} title="勾选加入批处理" />
              <span class="rec-code">${escapeHtml(item.record_code)}</span>
            </div>
            <span class="badge ${badgeCls}">${badgeTxt}</span>
          </div>
          <div class="rec-sub">
            <span class="rec-fname" title="${escapeHtml(item.file_name)}">${escapeHtml(item.file_name)}</span>
            <span class="rec-area">${escapeHtml(areaTag)}</span>
          </div>
          <div class="rec-meta">
            <span>${item.capture_time.slice(0, 19)}</span>
            <span>${item.relative_altitude} m</span>
          </div>
        </div>`;
    })
    .join("");
  container.innerHTML = html;

  container.querySelectorAll(".rec-check").forEach((cb) => {
    cb.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleBatchCode(cb.dataset.checkCode, cb.checked);
    });
  });

  container.querySelectorAll(".record-item").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest(".rec-check")) return;
      selectRecord(el.dataset.code, true);
    });
  });
}

function updateListSelectionIncremental(code) {
  const container = document.getElementById("recordList");
  const prev = container.querySelector(".record-item.active");
  if (prev) prev.classList.remove("active");
  if (!code) return;
  const target = container.querySelector(`.record-item[data-code="${CSS.escape(code)}"]`);
  if (target) {
    target.classList.add("active");
    target.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

function updatePlaybackLabel() {
  const idx = state.items.findIndex((x) => x.record_code === state.selectedCode);
  const slider = document.getElementById("flightSlider");
  if (idx >= 0) {
    slider.value = idx;
    const item = state.items[idx];
    document.getElementById("playbackCounter").textContent = `${idx + 1} / ${state.items.length}`;
    document.getElementById("playbackTime").textContent = `${item.capture_time.slice(11, 19)} · ${item.relative_altitude}m`;
  } else {
    document.getElementById("playbackCounter").textContent = `0 / ${state.items.length}`;
    document.getElementById("playbackTime").textContent = "--";
  }
}

let selectSeq = 0;
let editContext = null;

function closeEditModal() {
  editContext = null;
  document.getElementById("editModal").classList.add("hidden");
}

function resetRecordDetail(message) {
  state.selectedDetail = null;
  state.currentRawMediaUrl = null;
  state.currentRawThumbUrl = null;
  state.currentDetectedMediaUrl = null;
  state.mediaViewMode = "raw";
  document.getElementById("mediaDetectToggleBar")?.classList.add("hidden");
  document.getElementById("btnDetectCurrentVideo")?.classList.add("hidden");
  document.getElementById("btnImportVideoSrt")?.classList.add("hidden");
  document.getElementById("btnOpenCompare")?.classList.add("hidden");
  if (dronePulseMarker && trackLayerGroup) {
    trackLayerGroup.removeLayer(dronePulseMarker);
    dronePulseMarker = null;
  }
  closeEditModal();
  document.getElementById("detailContent").classList.add("hidden");
  const empty = document.getElementById("detailEmpty");
  empty.textContent = message;
  empty.classList.remove("hidden");
  for (const id of ["btnEditRecord", "btnDeleteRecord", "btnRunAi"]) {
    document.getElementById(id).disabled = true;
  }
  document.getElementById("btnEditRecord").classList.add("hidden");
  document.getElementById("btnDeleteRecord").classList.add("hidden");
  const img = document.getElementById("previewImg");
  img.onload = img.onerror = null;
  img.removeAttribute("src");
  img.classList.add("hidden");
  const video = document.getElementById("previewVideo");
  video.pause();
  video.removeAttribute("src");
  video.load();
  video.classList.add("hidden");
  document.getElementById("openOriginalLink").removeAttribute("href");
  document.getElementById("lightboxModal").classList.add("hidden");
  document.getElementById("lightboxImg").removeAttribute("src");
  document.getElementById("lightboxOrigLink").removeAttribute("href");
  document.getElementById("metaGrid").replaceChildren();
  renderAiReportsHistory([]);
}

function clearSelection() {
  ++selectSeq;
  state.selectedCode = null;
  resetRecordDetail("点击列表或地图选择一条巡检记录。");
  document.getElementById("detailCode").textContent = "未选择记录";
  document.getElementById("detailSub").textContent = "";
  updateListSelectionIncremental(null);
  updatePlaybackLabel();
}

async function selectRecord(recordCode, flyToMap = true) {
  if (!recordCode || state.searchPending) return;
  const quickItem = state.itemsByCode.get(recordCode) || state.allItemsByCode.get(recordCode);
  if (!quickItem) return;
  const prevCode = lastHighlightedCode;
  const showLightbox = !document.getElementById("lightboxModal").classList.contains("hidden");
  const mySeq = ++selectSeq;
  state.selectedCode = recordCode;
  resetRecordDetail("正在读取当前记录…");
  document.getElementById("detailCode").textContent = quickItem.record_code;
  document.getElementById("detailSub").textContent = quickItem.file_name;
  update2dSelectionIncremental(prevCode, recordCode, flyToMap);
  updateListSelectionIncremental(recordCode);
  updatePlaybackLabel();
  if (state.viewMode === "3d") render3dCube();
  if (state.viewMode === "3d_scene") scene3dCtrl?.syncOverlays();
  if (state.viewMode === "3d_tiles") tiles3dCtrl?.syncOverlays();

  let item;
  try {
    item = await apiFetch("/api/inspections/by-code/" + encodeURIComponent(recordCode));
    if (mySeq !== selectSeq || state.selectedCode !== recordCode) return;
    if (item?.record_code !== recordCode) throw new Error("详情编号不一致");
    if ((item.mission_id ?? null) !== (quickItem.mission_id ?? null)) throw new Error("记录所属项目已变更，请重新检索");
  } catch (err) {
    if (mySeq === selectSeq && state.selectedCode === recordCode) {
      resetRecordDetail("无法读取 " + recordCode + "：" + err.message + "。可再次点击记录重试。");
    }
    return;
  }
  state.selectedDetail = item;
  document.getElementById("detailEmpty").classList.add("hidden");
  document.getElementById("detailContent").classList.remove("hidden");
  document.getElementById("detailSub").textContent = item.file_name + " · " + (item.area_name || item.mission_name || "湘潭市");
  const isAdmin = state.user?.role === "admin";
  for (const id of ["btnEditRecord", "btnDeleteRecord"]) {
    const btn = document.getElementById(id);
    btn.classList.toggle("hidden", !isAdmin);
    btn.disabled = !isAdmin;
  }
  document.getElementById("btnRunAi").disabled = false;

  // 媒体预览
  const imgEl = document.getElementById("previewImg");
  const vidEl = document.getElementById("previewVideo");
  const vidBar = document.getElementById("videoTrackModeBar");
  const loadEl = document.getElementById("mediaLoading");
  const fbEl = document.getElementById("mediaFallback");
  const linkEl = document.getElementById("openOriginalLink");
  const lightBtn = document.getElementById("btnOpenLightbox");

  imgEl.onload = null;
  imgEl.onerror = null;
  imgEl.classList.add("hidden");
  vidEl.classList.add("hidden");
  vidBar.classList.add("hidden");
  loadEl.classList.add("hidden");
  fbEl.classList.add("hidden");
  linkEl.classList.add("hidden");
  lightBtn.classList.add("hidden");

  const encodedMedia = item.media_path.split("/").map(encodeURIComponent).join("/");
  const fullUrl = `./media/${encodedMedia}`;
  const thumbUrl = `${fullUrl}?thumb=1`;
  state.currentRawMediaUrl = fullUrl;
  state.currentRawThumbUrl = thumbUrl;
  state.currentDetectedMediaUrl = null;
  state.mediaViewMode = "raw";
  document.getElementById("mediaDetectToggleBar")?.classList.add("hidden");

  const detVidBtn = document.getElementById("btnDetectCurrentVideo");
  const importSrtBtn = document.getElementById("btnImportVideoSrt");
  const compareBtn = document.getElementById("btnOpenCompare");
  detVidBtn?.classList.add("hidden");
  importSrtBtn?.classList.add("hidden");
  compareBtn?.classList.add("hidden");

  if (item.data_type === "video") {
    vidEl.src = fullUrl;
    vidEl.classList.remove("hidden");
    if (item.track_points && item.track_points.length) {
      vidBar.classList.remove("hidden");
    }
    detVidBtn?.classList.remove("hidden");
    if (isAdmin) importSrtBtn?.classList.remove("hidden");
    linkEl.href = fullUrl;
    linkEl.textContent = "新窗口打开视频";
    linkEl.classList.remove("hidden");
  } else {
    loadEl.classList.remove("hidden");
    const showLoadedImg = () => {
      if (mySeq !== selectSeq) return;
      loadEl.classList.add("hidden");
      fbEl.classList.add("hidden");
      imgEl.classList.remove("hidden");
      lightBtn.classList.remove("hidden");
      compareBtn?.classList.remove("hidden");
    };
    imgEl.onload = showLoadedImg;
    imgEl.onerror = () => {
      if (mySeq !== selectSeq) return;
      loadEl.classList.add("hidden");
      imgEl.classList.add("hidden");
      lightBtn.classList.add("hidden");
      fbEl.textContent = `图片暂不可预览（请确认本地目录或通过 start_system.bat 启动服务）：${item.media_path}`;
      fbEl.classList.remove("hidden");
    };
    const latestDetPath = item.ai_reports?.[0]?.detected_image_path || null;
    if (!latestDetPath) {
      imgEl.src = thumbUrl;
      if (imgEl.complete && imgEl.naturalWidth > 0) {
        showLoadedImg();
      }
    }
    linkEl.href = fullUrl;
    linkEl.textContent = "查看原始高清图";
    linkEl.classList.remove("hidden");
  }

  // 元数据网格（全部转义，杜绝 XSS）
  const typeText = item.data_type === "ortho_photo" ? "正射照片" : item.data_type === "oblique_photo" ? "倾斜摄影照片" : "巡检视频";
  const rtkText = item.rtk_flag === 50 ? "50 (RTK固定解)" : item.rtk_flag ?? "-";
  document.getElementById("metaGrid").innerHTML = `
    <div class="meta-cell"><span>无人机型号</span><strong>${escapeHtml(item.device_model)}</strong></div>
    <div class="meta-cell"><span>数据类型</span><strong>${escapeHtml(typeText)}</strong></div>
    <div class="meta-cell"><span>拍摄时间</span><strong>${escapeHtml(item.capture_time)}</strong></div>
    <div class="meta-cell"><span>巡检人员</span><strong>${escapeHtml(item.inspector)}</strong></div>
    <div class="meta-cell"><span>WGS84 经纬度</span><strong>${Number(item.longitude).toFixed(6)}, ${Number(item.latitude).toFixed(6)}</strong></div>
    <div class="meta-cell"><span>相对 / 绝对高度</span><strong>${escapeHtml(item.relative_altitude)}m / ${escapeHtml(item.absolute_altitude ?? "-")}m</strong></div>
    <div class="meta-cell"><span>云台俯仰 / 偏航</span><strong>${escapeHtml(item.gimbal_pitch ?? "-")}° / ${escapeHtml(item.gimbal_yaw ?? "-")}°</strong></div>
    <div class="meta-cell"><span>RTK 定位状态</span><strong>${escapeHtml(rtkText)}</strong></div>
  `;

  renderAiReportsHistory(item.ai_reports || []);
  syncRunAiButtonState();

  if (item.data_type !== "video" && showLightbox) {
    openLightboxForCurrent();
  }
}

let currentAiReportId = null;
let autoShowDetectedOnce = false;

function setPreviewImageMode(mode) {
  const imgEl = document.getElementById("previewImg");
  const linkEl = document.getElementById("openOriginalLink");
  const btnRaw = document.getElementById("btnShowRawImg");
  const btnDet = document.getElementById("btnShowDetImg");
  if (!state.selectedDetail || state.selectedDetail.data_type === "video") return;

  const useDet = mode === "detected" && Boolean(state.currentDetectedMediaUrl);
  state.mediaViewMode = useDet ? "detected" : "raw";
  btnRaw?.classList.toggle("active", !useDet);
  btnDet?.classList.toggle("active", useDet);

  const targetThumb = useDet ? `${state.currentDetectedMediaUrl}?thumb=1` : state.currentRawThumbUrl;
  const targetFull = useDet ? state.currentDetectedMediaUrl : state.currentRawMediaUrl;
  if (imgEl && targetThumb && imgEl.getAttribute("src") !== targetThumb) {
    imgEl.src = targetThumb;
  }
  if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
    document.getElementById("mediaLoading")?.classList.add("hidden");
    document.getElementById("mediaFallback")?.classList.add("hidden");
    imgEl.classList.remove("hidden");
    document.getElementById("btnOpenLightbox")?.classList.remove("hidden");
    document.getElementById("btnOpenCompare")?.classList.remove("hidden");
  }
  if (linkEl && targetFull) {
    linkEl.href = targetFull;
    linkEl.textContent = useDet ? "查看检测高清图" : "查看原始高清图";
  }
}

function renderAiDetectionChips(report) {
  const chipsEl = document.getElementById("aiDetectChips");
  if (!chipsEl) return;
  if (!report || !report.detected_objects_json) {
    chipsEl.classList.add("hidden");
    chipsEl.innerHTML = "";
    return;
  }
  let parsed = null;
  try {
    parsed = typeof report.detected_objects_json === "string"
      ? JSON.parse(report.detected_objects_json)
      : report.detected_objects_json;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !parsed.counts_cn) {
    chipsEl.classList.add("hidden");
    chipsEl.innerHTML = "";
    return;
  }
  const pills = [
    `<span class="detect-chip total">检出目标 ${Number(parsed.total || 0)}</span>`,
  ];
  if (parsed.avg_conf) {
    pills.push(`<span class="detect-chip">置信度 ${Number(parsed.avg_conf).toFixed(2)}</span>`);
  }
  Object.entries(parsed.counts_cn).forEach(([label, count]) => {
    const cls = (label === "行人" || label === "人群") ? "people" : "vehicle";
    pills.push(`<span class="detect-chip ${cls}">${escapeHtml(label)} ${Number(count)}</span>`);
  });
  chipsEl.innerHTML = pills.join("");
  chipsEl.classList.remove("hidden");
}

function applyActiveAiReport(report, preferDetected = false) {
  const aiOut = document.getElementById("aiReportOutput");
  const docxLink = document.getElementById("btnDownloadAiDocx");
  const toggleBar = document.getElementById("mediaDetectToggleBar");
  const reviewBadge = document.getElementById("aiReviewBadge");

  if (!report) {
    currentAiReportId = null;
    docxLink?.classList.add("hidden");
    toggleBar?.classList.add("hidden");
    state.currentDetectedMediaUrl = null;
    renderAiDetectionChips(null);
    return;
  }

  currentAiReportId = report.id;
  if (reviewBadge) {
    const st = report.review_status || "待复核";
    reviewBadge.textContent = st;
    reviewBadge.className = `review-pill ${reviewStatusClass(st)}`;
  }
  aiOut.classList.remove("muted");
  const noteBlock = report.review_note
    ? `<div style="margin-top:8px;padding:6px 8px;background:#eff6ff;border-left:3px solid #2563eb;border-radius:4px;font-size:11.5px;"><strong>人工复核意见（${escapeHtml(report.reviewer || "复核人")}）：</strong>${escapeHtml(report.review_note)}</div>`
    : "";
  aiOut.innerHTML = renderSimpleMarkdown(report.report_markdown || "") + noteBlock;
  renderAiDetectionChips(report);

  if (docxLink && report.id) {
    docxLink.href = `/api/ai/reports/${report.id}/docx`;
    docxLink.classList.remove("hidden");
  }

  if (report.detected_image_path && state.selectedDetail?.data_type !== "video") {
    state.currentDetectedMediaUrl = encodeMediaRelPath(report.detected_image_path);
    toggleBar?.classList.remove("hidden");
    if (preferDetected) {
      setPreviewImageMode("detected");
    }
  } else {
    state.currentDetectedMediaUrl = null;
    toggleBar?.classList.add("hidden");
    setPreviewImageMode("raw");
  }
}

function renderAiReportsHistory(reports) {
  const bar = document.getElementById("aiHistoryBar");
  const sel = document.getElementById("aiHistorySelect");
  const delBtn = document.getElementById("btnDeleteAiReport");
  const aiOut = document.getElementById("aiReportOutput");
  const isAdmin = Boolean(state.user && state.user.role === "admin");

  if (!reports || !reports.length) {
    applyActiveAiReport(null);
    bar.classList.add("hidden");
    if (delBtn) delBtn.classList.add("hidden");
    aiOut.classList.add("muted");
    aiOut.textContent = "该记录暂无分析报告，点击上方“开始分析”执行目标检测并入库。";
    return;
  }

  bar.classList.remove("hidden");
  if (delBtn) delBtn.classList.toggle("hidden", !isAdmin);
  sel.innerHTML = reports
    .map(
      (r, idx) =>
        `<option value="${idx}">#${reports.length - idx} ${r.analysis_type_cn || r.analysis_type} (${r.created_at})</option>`
    )
    .join("");
  sel.onchange = () => {
    const r = reports[Number(sel.value)];
    if (r) applyActiveAiReport(r, Boolean(r.detected_image_path));
  };
  const preferDet = autoShowDetectedOnce || Boolean(reports[0].detected_image_path);
  autoShowDetectedOnce = false;
  applyActiveAiReport(reports[0], preferDet);
}

function stepSelection(delta) {
  if (!state.items.length) return;
  let idx = state.items.findIndex((x) => x.record_code === state.selectedCode);
  if (idx < 0) idx = 0;
  const nextIdx = Math.max(0, Math.min(state.items.length - 1, idx + delta));
  selectRecord(state.items[nextIdx].record_code, "follow");
}

let analyzingRecordCode = null;
function syncRunAiButtonState() {
  const btn = document.getElementById("btnRunAi");
  if (!btn) return;
  const curCode = state.selectedDetail?.record_code || null;
  if (analyzingRecordCode && analyzingRecordCode === curCode) {
    btn.disabled = true;
    btn.textContent = "检测中...";
  } else {
    btn.disabled = !curCode;
    btn.textContent = "开始分析";
  }
}

let playSessionId = 0;
function startFlightPlayback() {
  if (!state.items.length) return;
  if (state.playTimer) {
    stopFlightPlayback();
    return;
  }
  const btn = document.getElementById("btnPlayFlight");
  btn.textContent = "暂停巡飞";
  const myPlayId = ++playSessionId;
  let idx = state.items.findIndex((x) => x.record_code === state.selectedCode);
  if (idx < 0 || idx >= state.items.length - 1) idx = -1;

  const tick = async () => {
    if (myPlayId !== playSessionId) return;
    idx += 1;
    if (idx >= state.items.length) {
      stopFlightPlayback();
      return;
    }
    // 预加载下一张缩略图，使高速巡飞时右侧预览更顺畅
    const nextItem = state.items[idx + 1];
    if (nextItem && nextItem.data_type !== "video" && nextItem.media_path) {
      const preload = new Image();
      preload.src = `${encodeMediaRelPath(nextItem.media_path)}?thumb=1`;
    }
    const t0 = performance.now();
    await selectRecord(state.items[idx].record_code, "follow");
    if (myPlayId !== playSessionId) return;
    const speedMs = Number(document.getElementById("playSpeed").value) || 650;
    const delay = Math.max(40, speedMs - (performance.now() - t0));
    state.playTimer = setTimeout(tick, delay);
  };
  state.playTimer = setTimeout(tick, 10);
}

function stopFlightPlayback() {
  ++playSessionId;
  if (state.playTimer) {
    clearTimeout(state.playTimer);
    state.playTimer = null;
  }
  document.getElementById("btnPlayFlight").textContent = "模拟巡飞";
}

// ============================================================================
// 统计图表弹窗（点击柱条直接联动筛选）
// ============================================================================
function renderStatsModal() {
  if (!state.statsData) return;
  const { summary, by_type, by_device, by_altitude_bucket, by_minute } = state.statsData;
  document.getElementById("statsOverviewCards").innerHTML = `
    <div class="kpi-card"><div class="kpi-val">${summary.total || 0}</div><div class="kpi-lbl">筛选总点位</div></div>
    <div class="kpi-card"><div class="kpi-val kpi-green">${summary.track_length_km || 0} km</div><div class="kpi-lbl">估算航线总长</div></div>
    <div class="kpi-card"><div class="kpi-val kpi-blue">${summary.avg_altitude || 0} m</div><div class="kpi-lbl">平均相对航高</div></div>
    <div class="kpi-card"><div class="kpi-val kpi-amber">${summary.min_altitude || 0} ~ ${summary.max_altitude || 0}m</div><div class="kpi-lbl">航高范围</div></div>
  `;

  const renderBars = (containerId, rows, labelKey, colorFn, onClickRow) => {
    const el = document.getElementById(containerId);
    const maxVal = Math.max(1, ...rows.map((r) => r.count));
    el.innerHTML = rows
      .map((r, i) => {
        const rawColor = String(colorFn(r) || "#2563eb");
        const safeColor = /^#[0-9a-fA-F]{3,8}$/.test(rawColor) ? rawColor : "#2563eb";
        return `
        <div class="bar-row" data-idx="${i}">
          <span>${escapeHtml(r[labelKey])}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${(r.count / maxVal) * 100}%;background:${safeColor}"></div></div>
          <span class="bar-val">${Number(r.count || 0)}</span>
        </div>`;
      })
      .join("");
    if (onClickRow) {
      el.querySelectorAll(".bar-row").forEach((rowEl) => {
        rowEl.addEventListener("click", () => onClickRow(rows[Number(rowEl.dataset.idx)]));
      });
    }
  };

  renderBars("chartByType", by_type || [], "label", (r) => r.color, (r) => {
    document.getElementById("fDataType").value = r.data_type;
    document.getElementById("statsModal").classList.add("hidden");
    runSearch(true);
  });

  renderBars("chartByDevice", by_device || [], "model_name", (r) => r.marker_color || "#2563eb", (r) => {
    document.getElementById("fDeviceId").value = String(r.device_id);
    document.getElementById("statsModal").classList.add("hidden");
    runSearch(true);
  });

  renderBars("chartByAltitude", by_altitude_bucket || [], "label", () => "#10b981", (r) => {
    document.getElementById("fMinAlt").value = r.min_alt !== null ? r.min_alt : "";
    document.getElementById("fMaxAlt").value = r.max_alt !== null ? r.max_alt : "";
    document.getElementById("statsModal").classList.add("hidden");
    runSearch(true);
  });

  renderBars("chartByMinute", by_minute || [], "minute", () => "#38bdf8", null);
}

// ============================================================================
// 看图灯箱 & 编辑弹窗
// ============================================================================
function openLightboxForCurrent() {
  if (!state.selectedDetail || state.selectedDetail.data_type === "video") return;
  const item = state.selectedDetail;
  const useDet = state.mediaViewMode === "detected" && Boolean(state.currentDetectedMediaUrl);
  const fullUrl = useDet ? state.currentDetectedMediaUrl : state.currentRawMediaUrl || encodeMediaRelPath(item.media_path);
  const tag = useDet ? "[检测结果图]" : "[原始影像]";
  document.getElementById("lightboxTitle").textContent =
    `${tag} ${item.record_code} · ${item.capture_time} · 航高 ${item.relative_altitude}m · 俯仰 ${item.gimbal_pitch}°`;
  document.getElementById("lightboxImg").src = fullUrl;
  document.getElementById("lightboxOrigLink").href = fullUrl;
  document.getElementById("lightboxOrigLink").textContent = useDet ? "新标签页打开检测框图" : "新标签页打开原图";
  document.getElementById("lightboxModal").classList.remove("hidden");
}

let topModalZ = 2050;
function bringModalToFront(el) {
  if (!el) return;
  el.style.zIndex = String(++topModalZ);
  el.classList.remove("hidden");
}

function renderMapLegend() {
  const body = document.getElementById("mapLegendBody");
  if (!body) return;

  const activeType = document.getElementById("fDataType")?.value || "all";
  const activeDev = document.getElementById("fDeviceId")?.value || "all";
  let itemsHtml = "";

  if (state.colorMode === "device") {
    itemsHtml = (state.devices || [])
      .map(
        (d) => `
        <button type="button" class="legend-btn ${activeDev === String(d.id) ? "active" : ""}" data-filter-device="${d.id}" title="点击按设备筛选">
          <i class="dot" style="background:${escapeHtml(d.marker_color || "#2563eb")};border:2px solid #fff;"></i>
          ${escapeHtml(d.model_name)}
        </button>`
      )
      .join("");
  } else {
    itemsHtml = `
      <button type="button" class="legend-btn ${activeType === "ortho_photo" ? "active" : ""}" data-filter-type="ortho_photo"><i class="dot dot-ortho"></i>正射照片</button>
      <button type="button" class="legend-btn ${activeType === "oblique_photo" ? "active" : ""}" data-filter-type="oblique_photo"><i class="dot dot-oblique"></i>倾斜照片</button>
      <button type="button" class="legend-btn ${activeType === "video" ? "active" : ""}" data-filter-type="video"><i class="dot dot-video"></i>视频</button>
    `;
  }

  body.innerHTML = `
    ${itemsHtml}
    <span class="legend-item"><i class="dot dot-selected"></i>当前选中</span>
    <span id="filterHighlightBadge" class="filter-mode-chip ${state.isFiltered ? "" : "hidden"}">筛选高亮：深色=命中 / 淡色=完整航线</span>
  `;

  body.querySelectorAll("[data-filter-type]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.filterType;
      const sel = document.getElementById("fDataType");
      sel.value = sel.value === target ? "all" : target;
      runSearch(false);
    });
  });
  body.querySelectorAll("[data-filter-device]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.filterDevice;
      const sel = document.getElementById("fDeviceId");
      sel.value = sel.value === target ? "all" : target;
      runSearch(false);
    });
  });
}

function openEditModal() {
  const item = state.selectedDetail;
  if (state.user?.role !== "admin" || state.searchPending || !item || item.record_code !== state.selectedCode) return;
  editContext = Object.freeze({ code: item.record_code, selection: selectSeq });
  document.getElementById("editForm").querySelector('[type="submit"]').disabled = false;
  document.getElementById("editCodeTitle").textContent = item.record_code;
  document.getElementById("eMissionId").value = item.mission_id != null ? String(item.mission_id) : "";
  document.getElementById("eDataType").value = item.data_type;
  document.getElementById("eDeviceId").value = String(item.device_id);
  document.getElementById("eCaptureTime").value = item.capture_time.replace(" ", "T");
  document.getElementById("eInspector").value = item.inspector;
  document.getElementById("eLon").value = item.longitude;
  document.getElementById("eLat").value = item.latitude;
  document.getElementById("eRelAlt").value = item.relative_altitude;
  document.getElementById("ePitch").value = item.gimbal_pitch ?? "";
  document.getElementById("editError").classList.add("hidden");
  bringModalToFront(document.getElementById("editModal"));
}

// ============================================================================
// 认证、项目管理与初始化
// ============================================================================
function updateAuthUI() {
  const badge = document.getElementById("userBadge");
  const createBtn = document.getElementById("btnOpenCreate");
  const manageBtn = document.getElementById("btnOpenManage");
  const projBtn = document.getElementById("btnOpenProject");
  const manageProjBtn = document.getElementById("btnManageProjects");
  const editBtn = document.getElementById("btnEditRecord");
  const delBtn = document.getElementById("btnDeleteRecord");
  const batchEditBtn = document.getElementById("btnBatchEdit");
  const batchDelBtn = document.getElementById("btnBatchDelete");
  const model3dBtn = document.getElementById("btnOpenModel3dModal");
  const tiles3dBtn = document.getElementById("btnOpenTiles3dModal");

  if (!state.user) {
    badge.textContent = "未登录";
    createBtn.classList.add("hidden");
    manageBtn.classList.add("hidden");
    projBtn.classList.add("hidden");
    manageProjBtn.classList.add("hidden");
    editBtn.classList.add("hidden");
    delBtn.classList.add("hidden");
    if (batchEditBtn) batchEditBtn.classList.add("hidden");
    if (batchDelBtn) batchDelBtn.classList.add("hidden");
    if (model3dBtn) model3dBtn.classList.add("hidden");
    if (tiles3dBtn) tiles3dBtn.classList.add("hidden");
    document.getElementById("loginModal").classList.remove("hidden");
  } else {
    const isAdmin = state.user.role === "admin";
    badge.textContent = `${state.user.real_name || state.user.username} (${isAdmin ? "管理员" : "普通用户"})`;
    createBtn.classList.toggle("hidden", !isAdmin);
    manageBtn.classList.toggle("hidden", !isAdmin);
    projBtn.classList.toggle("hidden", !isAdmin);
    manageProjBtn.classList.toggle("hidden", !isAdmin);
    const hasDetail = state.selectedDetail && state.selectedDetail.record_code === state.selectedCode;
    editBtn.classList.toggle("hidden", !isAdmin || !hasDetail);
    delBtn.classList.toggle("hidden", !isAdmin || !hasDetail);
    if (batchEditBtn) batchEditBtn.classList.toggle("hidden", !isAdmin);
    if (batchDelBtn) batchDelBtn.classList.toggle("hidden", !isAdmin);
    if (model3dBtn) model3dBtn.classList.toggle("hidden", !isAdmin);
    if (tiles3dBtn) tiles3dBtn.classList.toggle("hidden", !isAdmin);
    document.getElementById("loginModal").classList.add("hidden");
  }
}

async function loadInitialData(preserveFilters = false) {
  const request = ++workspaceSeq;
  const [health, devices, missions, visionModels, models3d, tiles3d] = await Promise.all([
    apiFetch("/api/health"),
    apiFetch("/api/devices"),
    apiFetch("/api/missions"),
    apiFetch("/api/vision/models").catch(() => []),
    apiFetch("/api/models3d").catch(() => ({ active_model_id: null, models: [] })),
    apiFetch("/api/tiles3d").catch(() => ({ active_tileset_id: null, tilesets: [] })),
  ]);
  if (request !== workspaceSeq) return;
  state.visionModels = visionModels || [];
  state.models3d = models3d || { active_model_id: null, models: [] };
  state.tiles3d = tiles3d || { active_tileset_id: null, tilesets: [] };
  populateVisionModelSelects();
  populateModels3dUI();
  populateTiles3dUI();
  // Preserve the user's latest selections, not the ones before the network wait.
  const prevFDev = preserveFilters ? document.getElementById("fDeviceId").value : "all";
  const prevFMis = preserveFilters ? document.getElementById("fMissionId").value : "all";
  const prevCMis = preserveFilters ? document.getElementById("cMissionId").value : "";
  const prevCDev = preserveFilters ? document.getElementById("cDeviceId").value : "";
  closeEditModal();
  document.getElementById("dbStatusText").textContent =
    `SQL Server (${health.driver}) · ${health.database} · 共 ${health.total_inspections} 条 · ${health.total_missions || 0} 项目`;

  state.devices = devices || [];
  state.missions = missions || [];

  const fDev = document.getElementById("fDeviceId");
  const cDev = document.getElementById("cDeviceId");
  const eDev = document.getElementById("eDeviceId");
  const pDev = document.getElementById("pDeviceId");
  const mDev = document.getElementById("mEditDeviceId");
  const beDev = document.getElementById("beDeviceId");
  fDev.innerHTML = '<option value="all">全部设备</option>';
  cDev.innerHTML = '<option value="">请选择设备</option>';
  eDev.innerHTML = "";
  pDev.innerHTML = "";
  if (mDev) mDev.innerHTML = "";
  if (beDev) beDev.innerHTML = '<option value="__keep__">（保持原有设备不变）</option>';
  state.devices.forEach((d) => {
    fDev.insertAdjacentHTML("beforeend", `<option value="${d.id}">${escapeHtml(d.model_name)} (${d.record_count})</option>`);
    const opt = `<option value="${d.id}">${escapeHtml(d.model_name)}</option>`;
    cDev.insertAdjacentHTML("beforeend", opt);
    eDev.insertAdjacentHTML("beforeend", opt);
    pDev.insertAdjacentHTML("beforeend", opt);
    if (mDev) mDev.insertAdjacentHTML("beforeend", opt);
    if (beDev) beDev.insertAdjacentHTML("beforeend", opt);
  });
  if (preserveFilters && [...cDev.options].some((o) => o.value === prevCDev)) {
    cDev.value = prevCDev;
  }
  if (preserveFilters && [...fDev.options].some((o) => o.value === prevFDev)) {
    fDev.value = prevFDev;
  }

  const fMis = document.getElementById("fMissionId");
  const cMis = document.getElementById("cMissionId");
  const eMis = document.getElementById("eMissionId");
  const beMis = document.getElementById("beMissionId");
  fMis.innerHTML = '<option value="all">全部项目 / 架次</option>';
  cMis.innerHTML = '<option value="">未归属独立数据</option>';
  eMis.innerHTML = '<option value="">未归属独立数据</option>';
  if (beMis) {
    beMis.innerHTML = '<option value="__keep__">（保持原有项目不变）</option><option value="__unassign__">移出项目（设为未归属独立数据）</option>';
  }
  state.missions.forEach((m) => {
    const label = `${escapeHtml(m.mission_name)} (${m.record_count})`;
    fMis.insertAdjacentHTML("beforeend", `<option value="${m.id}">${label}</option>`);
    cMis.insertAdjacentHTML("beforeend", `<option value="${m.id}">${label}</option>`);
    eMis.insertAdjacentHTML("beforeend", `<option value="${m.id}">${label}</option>`);
    if (beMis) beMis.insertAdjacentHTML("beforeend", `<option value="${m.id}">${label}</option>`);
  });
  if (preserveFilters && [...fMis.options].some((o) => o.value === prevFMis)) {
    fMis.value = prevFMis;
  }
  if (preserveFilters && prevCMis && [...cMis.options].some((o) => o.value === prevCMis)) {
    cMis.value = prevCMis;
  } else if (state.missions.length) {
    cMis.value = String(state.missions[0].id);
  }

  renderMapLegend();
  await runSearch(!preserveFilters, { refreshDetail: preserveFilters });
}

function populateVisionModelSelects() {
  const models = state.visionModels || [];
  if (!models.length) return;
  ["aiModelSelect", "rcBatchModelId", "vvModelId"].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    const prev = sel.value || "visdrone";
    sel.innerHTML = models
      .map((m) => {
        const suffix = m.weights_exists ? "" : "（权重缺失）";
        return `<option value="${escapeHtml(m.id)}" title="${escapeHtml(m.description || "")}">${escapeHtml(m.short_name || m.name)}${suffix}</option>`;
      })
      .join("");
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  });
}

function getActiveModel3d() {
  const list = state.models3d?.models || [];
  return list.find((m) => m.id === state.models3d?.active_model_id) || list[0] || null;
}

function populateModels3dUI() {
  const list = state.models3d?.models || [];
  const activeId = state.models3d?.active_model_id || list[0]?.id || "";
  const sel = document.getElementById("scene3dModelSelect");
  if (sel) {
    sel.innerHTML = list
      .map((m) => {
        const tag = m.is_placeholder ? "（概念模型）" : "（真实航测）";
        return `<option value="${escapeHtml(m.id)}" ${m.id === activeId ? "selected" : ""}>${escapeHtml(m.name)}${tag}</option>`;
      })
      .join("");
  }
  const tbody = document.getElementById("model3dListBody");
  if (tbody) {
    tbody.innerHTML = list
      .map((m) => {
        const isAct = m.id === activeId;
        const sizeMb = m.size_bytes ? `${(m.size_bytes / 1024 / 1024).toFixed(2)} MB` : "-";
        const delBtn = m.id === "xtu_campus_default"
          ? '<span class="muted">内置兜底</span>'
          : `<button type="button" class="btn btn-danger btn-xs" data-m3d-del="${escapeHtml(m.id)}">删除</button>`;
        return `
          <tr>
            <td><strong>${escapeHtml(m.name)}</strong>${isAct ? ' <span class="badge badge-video">当前激活</span>' : ""}<div class="muted">${escapeHtml(m.source_note || "")}</div></td>
            <td>${escapeHtml(m.region || "湘潭大学")}</td>
            <td>${sizeMb}</td>
            <td style="white-space:nowrap;">
              ${isAct ? "" : `<button type="button" class="btn btn-outline btn-xs" data-m3d-use="${escapeHtml(m.id)}">设为激活</button> `}
              ${delBtn}
            </td>
          </tr>`;
      })
      .join("");
    tbody.querySelectorAll("[data-m3d-use]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          state.models3d = await apiFetch(`/api/models3d/${encodeURIComponent(btn.dataset.m3dUse)}`, {
            method: "PUT",
            jsonBody: { set_active: true },
          });
          populateModels3dUI();
          if (state.viewMode === "3d_scene") scene3dCtrl?.loadModel(getActiveModel3d(), true);
          showToast("已切换当前激活三维模型", "ok");
        } catch (err) {
          showToast("切换失败：" + err.message, "err");
        }
      });
    });
    tbody.querySelectorAll("[data-m3d-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("确认删除该自定义三维模型文件？")) return;
        try {
          state.models3d = await apiFetch(`/api/models3d/${encodeURIComponent(btn.dataset.m3dDel)}`, {
            method: "DELETE",
          });
          populateModels3dUI();
          if (state.viewMode === "3d_scene") scene3dCtrl?.loadModel(getActiveModel3d(), true);
          showToast("已删除自定义三维模型", "ok");
        } catch (err) {
          showToast("删除失败：" + err.message, "err");
        }
      });
    });
  }
}

function getActiveTileset3d() {
  const list = state.tiles3d?.tilesets || [];
  return list.find((t) => t.id === state.tiles3d?.active_tileset_id) || list[0] || null;
}

function populateTiles3dUI() {
  const list = state.tiles3d?.tilesets || [];
  const activeId = state.tiles3d?.active_tileset_id || list[0]?.id || "";
  const sel = document.getElementById("tiles3dSelect");
  if (sel) {
    sel.innerHTML = list
      .map((t) => `<option value="${escapeHtml(t.id)}" ${t.id === activeId ? "selected" : ""}>${escapeHtml(t.name)}</option>`)
      .join("");
  }
  const tbody = document.getElementById("tiles3dListBody");
  if (tbody) {
    tbody.innerHTML = list
      .map((t) => {
        const isAct = t.id === activeId;
        const srcTag = t.source_type === "remote" ? "远程 URL" : t.source_type === "local_zip" ? "大疆 ZIP 包" : "本地标准瓦片";
        const delBtn = t.id === "xtu_tileset_local"
          ? '<span class="muted">内置兜底</span>'
          : `<button type="button" class="btn btn-danger btn-xs" data-t3d-del="${escapeHtml(t.id)}">删除</button>`;
        return `
          <tr>
            <td><strong>${escapeHtml(t.name)}</strong>${isAct ? ' <span class="badge badge-video">当前激活</span>' : ""}<div class="muted">${escapeHtml(t.url || "")}</div></td>
            <td>${srcTag}</td>
            <td>${Number(t.height_offset_m || 0)} m</td>
            <td style="white-space:nowrap;">
              ${isAct ? "" : `<button type="button" class="btn btn-outline btn-xs" data-t3d-use="${escapeHtml(t.id)}">激活</button> `}
              ${delBtn}
            </td>
          </tr>`;
      })
      .join("");
    tbody.querySelectorAll("[data-t3d-use]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          state.tiles3d = await apiFetch(`/api/tiles3d/${encodeURIComponent(btn.dataset.t3dUse)}`, {
            method: "PUT",
            jsonBody: { set_active: true },
          });
          populateTiles3dUI();
          if (state.viewMode === "3d_tiles") tiles3dCtrl?.loadTileset(getActiveTileset3d(), true);
          showToast("已切换当前激活 3D Tiles 场景", "ok");
        } catch (err) {
          showToast("切换失败：" + err.message, "err");
        }
      });
    });
    tbody.querySelectorAll("[data-t3d-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("确认删除该 3D Tiles 配置？")) return;
        try {
          state.tiles3d = await apiFetch(`/api/tiles3d/${encodeURIComponent(btn.dataset.t3dDel)}`, {
            method: "DELETE",
          });
          populateTiles3dUI();
          if (state.viewMode === "3d_tiles") tiles3dCtrl?.loadTileset(getActiveTileset3d(), true);
          showToast("已删除 3D Tiles 数据源", "ok");
        } catch (err) {
          showToast("删除失败：" + err.message, "err");
        }
      });
    });
  }
}

// ============================================================================
// ArcGIS 风格全工作台自由缩放、折叠与布局持久化引擎
// ============================================================================
const LAYOUT_STORAGE_KEY = "uav_layout_v2";

function loadLayoutState() {
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveLayoutState(patch) {
  try {
    const cur = loadLayoutState();
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ ...cur, ...patch }));
  } catch {
    // 忽略隐私模式存储异常
  }
}

let resizeRafPending = false;
function notifyViewportResize() {
  if (resizeRafPending) return;
  resizeRafPending = true;
  requestAnimationFrame(() => {
    resizeRafPending = false;
    if (map2d && state.viewMode === "2d") {
      map2d.invalidateSize();
      renderTrackArrows();
    }
    if (overviewMap && state.viewMode === "2d") {
      overviewMap.invalidateSize();
      syncOverviewBounds();
    }
    if (state.viewMode === "3d") render3dCube();
    if (state.viewMode === "3d_scene") scene3dCtrl?.resize();
    if (state.viewMode === "3d_tiles") tiles3dCtrl?.resize();
  });
}

function initWorkbenchLayout() {
  const workspace = document.querySelector(".workspace");
  const sidebar = document.getElementById("leftSidebar");
  const detailPanel = document.getElementById("detailPanel");
  const detailContent = document.getElementById("detailContent");
  const searchPane = document.getElementById("searchPane");
  const detailMediaPane = document.getElementById("detailMediaPane");
  const detailMetaPane = document.getElementById("detailMetaPane");
  const detailAiPane = document.getElementById("detailAiPane");
  const kpiStrip = document.getElementById("kpiStrip");
  const overviewBox = document.getElementById("overviewBox");
  const mapStage = document.querySelector(".map-stage");
  const mapLegend = document.getElementById("mapLegend");
  const chatDrawer = document.getElementById("aiChatDrawer");

  const resizerLeft = document.getElementById("resizerLeft");
  const resizerRight = document.getElementById("resizerRight");
  const resizerLeftSplit = document.getElementById("resizerLeftSplit");
  const resizerDetailMedia = document.getElementById("resizerDetailMedia");
  const resizerDetailAi = document.getElementById("resizerDetailAi");

  const btnExpandLeft = document.getElementById("btnExpandLeft");
  const btnExpandRight = document.getElementById("btnExpandRight");

  const setLeftCollapsed = (collapsed, persist = true) => {
    sidebar.classList.toggle("hidden", collapsed);
    resizerLeft.classList.toggle("hidden", collapsed);
    btnExpandLeft.classList.toggle("hidden", !collapsed);
    if (persist) saveLayoutState({ leftCollapsed: collapsed });
    notifyViewportResize();
  };

  const setRightCollapsed = (collapsed, persist = true) => {
    detailPanel.classList.toggle("hidden", collapsed);
    resizerRight.classList.toggle("hidden", collapsed);
    btnExpandRight.classList.toggle("hidden", !collapsed);
    if (persist) saveLayoutState({ rightCollapsed: collapsed });
    notifyViewportResize();
  };

  const toggleSubPane = (paneEl, btnEl, key, collapsedText = "▸", expandedText = "▾", persist = true, force = undefined) => {
    if (!paneEl || !btnEl) return;
    const next = force !== undefined ? force : !paneEl.classList.contains("pane-collapsed");
    paneEl.classList.toggle("pane-collapsed", next);
    btnEl.textContent = next ? collapsedText : expandedText;
    if (persist) saveLayoutState({ [key]: next });
  };

  // 恢复上次布局尺寸与折叠状态
  const applySavedLayout = () => {
    const saved = loadLayoutState();
    if (saved.leftW >= 220 && saved.leftW <= window.innerWidth * 0.65) {
      sidebar.style.width = `${saved.leftW}px`;
    }
    if (saved.rightW >= 250 && saved.rightW <= window.innerWidth * 0.65) {
      detailPanel.style.width = `${saved.rightW}px`;
    }
    if (saved.leftSearchH >= 96 && saved.leftSearchH <= window.innerHeight * 0.75) {
      searchPane.style.height = `${saved.leftSearchH}px`;
    }
    if (saved.detailMediaH >= 110 && saved.detailMediaH <= window.innerHeight * 0.68) {
      detailMediaPane.style.height = `${saved.detailMediaH}px`;
    }
    if (saved.detailMetaH >= 74 && saved.detailMetaH <= window.innerHeight * 0.6) {
      detailMetaPane.style.height = `${saved.detailMetaH}px`;
    }

    if (saved.leftCollapsed) setLeftCollapsed(true, false);
    if (saved.rightCollapsed) setRightCollapsed(true, false);
    if (saved.searchCollapsed) {
      toggleSubPane(searchPane, document.getElementById("btnToggleSearchPane"), "searchCollapsed", "▸", "▾", false, true);
    }
    if (saved.kpiCollapsed) {
      kpiStrip.classList.add("hidden");
      document.getElementById("btnToggleKpi").textContent = "▸ 统计";
    }
    if (saved.mediaCollapsed) {
      toggleSubPane(detailMediaPane, document.getElementById("btnToggleMediaPane"), "mediaCollapsed", "▸", "▾", false, true);
    }
    if (saved.metaCollapsed) {
      toggleSubPane(detailMetaPane, document.getElementById("btnToggleMetaPane"), "metaCollapsed", "▸", "▾", false, true);
    }
    if (saved.aiCollapsed) {
      toggleSubPane(detailAiPane, document.getElementById("btnToggleAiPane"), "aiCollapsed", "▸", "▾", false, true);
    }
    if (saved.overviewCollapsed) {
      overviewBox.classList.add("collapsed");
      document.getElementById("btnToggleOverview").textContent = "+";
    }
    if (saved.legendCollapsed) {
      mapLegend.classList.add("collapsed");
      document.getElementById("btnToggleLegend").textContent = "图例 ▸";
    }
    if (saved.overview && typeof saved.overview === "object") {
      const ov = saved.overview;
      if (ov.width >= 145) overviewBox.style.width = `${ov.width}px`;
      if (ov.height >= 110) overviewBox.style.height = `${ov.height}px`;
      if (ov.left != null && ov.top != null) {
        overviewBox.style.left = `${Math.max(0, ov.left)}px`;
        overviewBox.style.top = `${Math.max(0, ov.top)}px`;
        overviewBox.style.right = "auto";
        overviewBox.style.bottom = "auto";
      }
    }
    if (saved.chat && typeof saved.chat === "object") {
      const ch = saved.chat;
      if (ch.width >= 280) chatDrawer.style.width = `${ch.width}px`;
      if (ch.height >= 260) chatDrawer.style.height = `${ch.height}px`;
      if (ch.left != null && ch.top != null) {
        chatDrawer.style.left = `${Math.max(0, Math.min(window.innerWidth - 160, ch.left))}px`;
        chatDrawer.style.top = `${Math.max(0, Math.min(window.innerHeight - 100, ch.top))}px`;
        chatDrawer.style.right = "auto";
        chatDrawer.style.bottom = "auto";
      }
    }
    notifyViewportResize();
  };

  // 通用水平/垂直分栏拖拽器
  const bindSplitter = (resizerEl, axis, getStartVal, onDelta, onCommit) => {
    if (!resizerEl) return;
    resizerEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startPos = axis === "x" ? e.clientX : e.clientY;
      const startVal = getStartVal();
      resizerEl.classList.add("dragging");
      document.body.style.cursor = axis === "x" ? "col-resize" : "row-resize";

      const onMove = (ev) => {
        const delta = (axis === "x" ? ev.clientX : ev.clientY) - startPos;
        onDelta(startVal, delta);
        notifyViewportResize();
      };
      const onUp = () => {
        resizerEl.classList.remove("dragging");
        document.body.style.cursor = "";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        onCommit();
        notifyViewportResize();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  };

  // 1. 左侧栏左右调宽
  bindSplitter(
    resizerLeft,
    "x",
    () => sidebar.getBoundingClientRect().width,
    (startW, dx) => {
      const maxW = Math.max(320, workspace.getBoundingClientRect().width * 0.65);
      sidebar.style.width = `${Math.max(220, Math.min(maxW, startW + dx))}px`;
    },
    () => saveLayoutState({ leftW: Math.round(sidebar.getBoundingClientRect().width) })
  );

  // 2. 右侧栏左右调宽
  bindSplitter(
    resizerRight,
    "x",
    () => detailPanel.getBoundingClientRect().width,
    (startW, dx) => {
      const maxW = Math.max(320, workspace.getBoundingClientRect().width * 0.65);
      detailPanel.style.width = `${Math.max(250, Math.min(maxW, startW - dx))}px`;
    },
    () => saveLayoutState({ rightW: Math.round(detailPanel.getBoundingClientRect().width) })
  );

  // 3. 左侧：检索表单 vs 点位列表 上下比例
  bindSplitter(
    resizerLeftSplit,
    "y",
    () => searchPane.getBoundingClientRect().height,
    (startH, dy) => {
      if (searchPane.classList.contains("pane-collapsed")) {
        toggleSubPane(searchPane, document.getElementById("btnToggleSearchPane"), "searchCollapsed", "▸", "▾", true, false);
      }
      const maxH = Math.max(180, sidebar.getBoundingClientRect().height * 0.78);
      searchPane.style.height = `${Math.max(96, Math.min(maxH, startH + dy))}px`;
    },
    () => saveLayoutState({ leftSearchH: Math.round(searchPane.getBoundingClientRect().height) })
  );

  // 4. 右侧：影像预览区高度调节
  bindSplitter(
    resizerDetailMedia,
    "y",
    () => detailMediaPane.getBoundingClientRect().height,
    (startH, dy) => {
      if (detailMediaPane.classList.contains("pane-collapsed")) {
        toggleSubPane(detailMediaPane, document.getElementById("btnToggleMediaPane"), "mediaCollapsed", "▸", "▾", true, false);
      }
      const maxH = Math.max(180, detailContent.getBoundingClientRect().height * 0.68);
      detailMediaPane.style.height = `${Math.max(110, Math.min(maxH, startH + dy))}px`;
    },
    () => saveLayoutState({ detailMediaH: Math.round(detailMediaPane.getBoundingClientRect().height) })
  );

  // 5. 右侧：元数据属性表 vs AI 报告区高度调节
  bindSplitter(
    resizerDetailAi,
    "y",
    () => detailMetaPane.getBoundingClientRect().height,
    (startH, dy) => {
      if (detailMetaPane.classList.contains("pane-collapsed")) {
        toggleSubPane(detailMetaPane, document.getElementById("btnToggleMetaPane"), "metaCollapsed", "▸", "▾", true, false);
      }
      const maxH = Math.max(140, detailContent.getBoundingClientRect().height * 0.6);
      detailMetaPane.style.height = `${Math.max(74, Math.min(maxH, startH + dy))}px`;
    },
    () => saveLayoutState({ detailMetaH: Math.round(detailMetaPane.getBoundingClientRect().height) })
  );

  // 折叠/展开按钮绑定
  document.getElementById("btnCollapseLeft").addEventListener("click", () => setLeftCollapsed(true));
  btnExpandLeft.addEventListener("click", () => setLeftCollapsed(false));
  document.getElementById("btnCollapseRight").addEventListener("click", () => setRightCollapsed(true));
  btnExpandRight.addEventListener("click", () => setRightCollapsed(false));

  document.getElementById("btnToggleSearchPane").addEventListener("click", (e) => {
    toggleSubPane(searchPane, e.currentTarget, "searchCollapsed");
  });
  document.getElementById("btnToggleKpi").addEventListener("click", (e) => {
    const collapsed = !kpiStrip.classList.contains("hidden");
    kpiStrip.classList.toggle("hidden", collapsed);
    e.currentTarget.textContent = collapsed ? "▸ 统计" : "▾ 统计";
    saveLayoutState({ kpiCollapsed: collapsed });
  });
  document.getElementById("btnToggleMediaPane").addEventListener("click", (e) => {
    toggleSubPane(detailMediaPane, e.currentTarget, "mediaCollapsed");
  });
  document.getElementById("btnToggleMetaPane").addEventListener("click", (e) => {
    toggleSubPane(detailMetaPane, e.currentTarget, "metaCollapsed");
  });
  document.getElementById("btnToggleAiPane").addEventListener("click", (e) => {
    toggleSubPane(detailAiPane, e.currentTarget, "aiCollapsed");
  });
  document.getElementById("btnToggleOverview").addEventListener("click", (e) => {
    const collapsed = !overviewBox.classList.contains("collapsed");
    overviewBox.classList.toggle("collapsed", collapsed);
    e.currentTarget.textContent = collapsed ? "+" : "−";
    saveLayoutState({ overviewCollapsed: collapsed });
    if (!collapsed) notifyViewportResize();
  });
  document.getElementById("btnToggleLegend").addEventListener("click", (e) => {
    const collapsed = !mapLegend.classList.contains("collapsed");
    mapLegend.classList.toggle("collapsed", collapsed);
    e.currentTarget.textContent = collapsed ? "图例 ▸" : "图例 ▾";
    saveLayoutState({ legendCollapsed: collapsed });
  });

  // 通用浮动窗拖拽定位（鹰眼 / AI 问答抽屉 / 弹窗）
  const bindFloatingDrag = (boxEl, handleEl, boundsEl, onCommit) => {
    if (!boxEl || !handleEl) return;
    handleEl.addEventListener("mousedown", (e) => {
      if (e.target.closest("button, a, input, select")) return;
      e.preventDefault();
      e.stopPropagation();

      const boxRect = boxEl.getBoundingClientRect();
      const bRect = boundsEl
        ? boundsEl.getBoundingClientRect()
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

      let startLeft = boxRect.left - bRect.left;
      let startTop = boxRect.top - bRect.top;
      const startX = e.clientX;
      const startY = e.clientY;

      boxEl.style.left = `${startLeft}px`;
      boxEl.style.top = `${startTop}px`;
      boxEl.style.right = "auto";
      boxEl.style.bottom = "auto";

      const onMove = (ev) => {
        const curBounds = boundsEl
          ? boundsEl.getBoundingClientRect()
          : { width: window.innerWidth, height: window.innerHeight };
        const maxL = Math.max(0, curBounds.width - boxRect.width);
        const maxT = Math.max(0, curBounds.height - boxRect.height);
        const nextL = Math.max(0, Math.min(maxL, startLeft + (ev.clientX - startX)));
        const nextT = Math.max(0, Math.min(maxT, startTop + (ev.clientY - startY)));
        boxEl.style.left = `${nextL}px`;
        boxEl.style.top = `${nextT}px`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (onCommit) onCommit(boxEl);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  };

  // 通用浮动窗边角缩放（支持 se / sw / nw）
  const bindFloatingResize = (boxEl, boundsEl, minW, minH, onStep, onCommit) => {
    if (!boxEl) return;
    boxEl.querySelectorAll(".float-resize-handle").forEach((handle) => {
      handle.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const dir = handle.dataset.dir || "se";
        const boxRect = boxEl.getBoundingClientRect();
        const bRect = boundsEl
          ? boundsEl.getBoundingClientRect()
          : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

        const startL = boxRect.left - bRect.left;
        const startT = boxRect.top - bRect.top;
        const startW = boxRect.width;
        const startH = boxRect.height;
        const startX = e.clientX;
        const startY = e.clientY;

        boxEl.style.left = `${startL}px`;
        boxEl.style.top = `${startT}px`;
        boxEl.style.right = "auto";
        boxEl.style.bottom = "auto";

        const onMove = (ev) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          const curBounds = boundsEl
            ? boundsEl.getBoundingClientRect()
            : { width: window.innerWidth, height: window.innerHeight };

          let nextL = startL;
          let nextT = startT;
          let nextW = startW;
          let nextH = startH;

          if (dir.includes("e")) {
            nextW = Math.max(minW, Math.min(curBounds.width - startL, startW + dx));
          }
          if (dir.includes("s")) {
            nextH = Math.max(minH, Math.min(curBounds.height - startT, startH + dy));
          }
          if (dir.includes("w")) {
            const proposedW = Math.max(minW, Math.min(startL + startW, startW - dx));
            nextL = startL + (startW - proposedW);
            nextW = proposedW;
          }
          if (dir.includes("n")) {
            const proposedH = Math.max(minH, Math.min(startT + startH, startH - dy));
            nextT = startT + (startH - proposedH);
            nextH = proposedH;
          }

          boxEl.style.left = `${nextL}px`;
          boxEl.style.top = `${nextT}px`;
          boxEl.style.width = `${nextW}px`;
          boxEl.style.height = `${nextH}px`;
          if (onStep) onStep();
        };

        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          if (onCommit) onCommit(boxEl);
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    });
  };

  const persistOverviewRect = () => {
    saveLayoutState({
      overview: {
        left: parseFloat(overviewBox.style.left),
        top: parseFloat(overviewBox.style.top),
        width: Math.round(overviewBox.getBoundingClientRect().width),
        height: Math.round(overviewBox.getBoundingClientRect().height),
      },
    });
  };
  bindFloatingDrag(overviewBox, document.getElementById("overviewDragHandle"), mapStage, persistOverviewRect);
  bindFloatingResize(overviewBox, mapStage, 145, 110, notifyViewportResize, persistOverviewRect);

  const persistChatRect = () => {
    saveLayoutState({
      chat: {
        left: parseFloat(chatDrawer.style.left),
        top: parseFloat(chatDrawer.style.top),
        width: Math.round(chatDrawer.getBoundingClientRect().width),
        height: Math.round(chatDrawer.getBoundingClientRect().height),
      },
    });
  };
  bindFloatingDrag(chatDrawer, document.getElementById("aiChatDragHandle"), null, persistChatRect);
  bindFloatingResize(chatDrawer, null, 280, 260, null, persistChatRect);

  // 允许各业务弹窗拖拽移动标题栏并原生边角拉伸大小
  document.querySelectorAll(".resizable-modal").forEach((card) => {
    const head = card.querySelector(".modal-head");
    if (!head) return;
    head.addEventListener("mousedown", (e) => {
      if (e.target.closest("button, a, input, select")) return;
      e.preventDefault();
      const rect = card.getBoundingClientRect();
      card.style.position = "fixed";
      card.style.margin = "0";
      card.style.left = `${rect.left}px`;
      card.style.top = `${rect.top}px`;
      const startX = e.clientX;
      const startY = e.clientY;
      const startL = rect.left;
      const startT = rect.top;

      const onMove = (ev) => {
        const nextL = Math.max(0, Math.min(window.innerWidth - 120, startL + (ev.clientX - startX)));
        const nextT = Math.max(0, Math.min(window.innerHeight - 60, startT + (ev.clientY - startY)));
        card.style.left = `${nextL}px`;
        card.style.top = `${nextT}px`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  });

  // 一键重置全部工作台布局
  document.getElementById("btnResetLayout").addEventListener("click", () => {
    localStorage.removeItem(LAYOUT_STORAGE_KEY);
    localStorage.removeItem("uav_sidebar_width");
    localStorage.removeItem("uav_detail_width");

    sidebar.style.width = "";
    detailPanel.style.width = "";
    searchPane.style.height = "";
    detailMediaPane.style.height = "";
    detailMetaPane.style.height = "";

    setLeftCollapsed(false, false);
    setRightCollapsed(false, false);
    toggleSubPane(searchPane, document.getElementById("btnToggleSearchPane"), "searchCollapsed", "▸", "▾", false, false);
    toggleSubPane(detailMediaPane, document.getElementById("btnToggleMediaPane"), "mediaCollapsed", "▸", "▾", false, false);
    toggleSubPane(detailMetaPane, document.getElementById("btnToggleMetaPane"), "metaCollapsed", "▸", "▾", false, false);
    toggleSubPane(detailAiPane, document.getElementById("btnToggleAiPane"), "aiCollapsed", "▸", "▾", false, false);

    kpiStrip.classList.remove("hidden");
    document.getElementById("btnToggleKpi").textContent = "▾ 统计";

    overviewBox.classList.remove("collapsed");
    document.getElementById("btnToggleOverview").textContent = "−";
    ["left", "top", "right", "bottom", "width", "height"].forEach((prop) => {
      overviewBox.style[prop] = "";
      chatDrawer.style[prop] = "";
    });

    mapLegend.classList.remove("collapsed");
    document.getElementById("btnToggleLegend").textContent = "图例 ▾";

    document.querySelectorAll(".resizable-modal").forEach((card) => {
      ["position", "margin", "left", "top", "width", "height"].forEach((p) => (card.style[p] = ""));
    });

    notifyViewportResize();
  });

  applySavedLayout();
}

// ============================================================================
// 事件绑定
// ============================================================================
function bindEvents() {
  // 视图切换（2D 地图 / 3D 湘潭大学实景建模 / 3D Tiles 大疆倾斜摄影 / 3D 时空立方体）
  const setViewMode = (mode) => {
    state.viewMode = mode;
    document.getElementById("btnView2d").classList.toggle("active", mode === "2d");
    document.getElementById("btnView3dScene")?.classList.toggle("active", mode === "3d_scene");
    document.getElementById("btnView3dTiles")?.classList.toggle("active", mode === "3d_tiles");
    document.getElementById("btnView3d").classList.toggle("active", mode === "3d");
    document.getElementById("map2d").classList.toggle("hidden", mode !== "2d");
    document.getElementById("view3dScene")?.classList.toggle("hidden", mode !== "3d_scene");
    document.getElementById("view3dTiles")?.classList.toggle("hidden", mode !== "3d_tiles");
    document.getElementById("view3d").classList.toggle("hidden", mode !== "3d");
    document.getElementById("basemapSwitch").classList.toggle("hidden", mode !== "2d");
    document.getElementById("overviewBox").classList.toggle("hidden", mode !== "2d");
    document.getElementById("measureToolbar").classList.toggle("hidden", mode !== "2d");
    if (mode === "2d") {
      setTimeout(notifyViewportResize, 50);
    } else if (mode === "3d_scene") {
      const m = getActiveModel3d();
      if (m) scene3dCtrl?.loadModel(m);
      setTimeout(() => {
        scene3dCtrl?.resize();
        scene3dCtrl?.syncOverlays();
      }, 40);
    } else if (mode === "3d_tiles") {
      const ts = getActiveTileset3d();
      if (ts) tiles3dCtrl?.loadTileset(ts);
      setTimeout(() => tiles3dCtrl?.resize(), 60);
    } else {
      render3dCube();
    }
  };
  document.getElementById("btnView2d").addEventListener("click", () => setViewMode("2d"));
  document.getElementById("btnView3dScene")?.addEventListener("click", () => setViewMode("3d_scene"));
  document.getElementById("btnView3dTiles")?.addEventListener("click", () => setViewMode("3d_tiles"));
  document.getElementById("btnView3d").addEventListener("click", () => setViewMode("3d"));

  // 3D Tiles (tileset.json) 工具栏与导入弹窗事件
  document.getElementById("tiles3dSelect")?.addEventListener("change", (e) => {
    const id = e.target.value;
    const ts = (state.tiles3d?.tilesets || []).find((x) => x.id === id);
    if (ts) {
      state.tiles3d.active_tileset_id = id;
      tiles3dCtrl?.loadTileset(ts, true);
    }
  });
  document.getElementById("btnTiles3dFlyModel")?.addEventListener("click", () => tiles3dCtrl?.flyToTileset());
  document.getElementById("btnTiles3dFlySel")?.addEventListener("click", () => tiles3dCtrl?.flyToSelected());
  document.getElementById("btnOpenTiles3dModal")?.addEventListener("click", () => {
    document.getElementById("tiles3dError").classList.add("hidden");
    populateTiles3dUI();
    bringModalToFront(document.getElementById("tiles3dModal"));
  });
  document.getElementById("btnCloseTiles3d")?.addEventListener("click", () =>
    document.getElementById("tiles3dModal").classList.add("hidden")
  );
  document.getElementById("tiles3dZipForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("tiles3dError");
    const btn = document.getElementById("btnSubmitTiles3dZip");
    const file = document.getElementById("t3dZipFile")?.files?.[0];
    errEl.classList.add("hidden");
    if (!file) return;
    btn.disabled = true;
    btn.textContent = "正在解压托管...";
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("name", document.getElementById("t3dZipName").value.trim());
      fd.append("height_offset_m", document.getElementById("t3dZipHeight").value || "0");
      state.tiles3d = await apiFetch("/api/tiles3d/upload-zip", { method: "POST", body: fd });
      populateTiles3dUI();
      document.getElementById("tiles3dZipForm").reset();
      document.getElementById("tiles3dModal").classList.add("hidden");
      setViewMode("3d_tiles");
      tiles3dCtrl?.loadTileset(getActiveTileset3d(), true);
      showToast("大疆 3D Tiles 压缩包解压托管成功", "ok");
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btn.textContent = "解压托管并加载";
    }
  });
  document.getElementById("tiles3dUrlForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("tiles3dError");
    const btn = document.getElementById("btnSubmitTiles3dUrl");
    errEl.classList.add("hidden");
    btn.disabled = true;
    try {
      state.tiles3d = await apiFetch("/api/tiles3d/register-url", {
        method: "POST",
        jsonBody: {
          url: document.getElementById("t3dUrlInput").value.trim(),
          name: document.getElementById("t3dUrlName").value.trim(),
          height_offset_m: Number(document.getElementById("t3dUrlHeight").value || 0),
          set_active: true,
        },
      });
      populateTiles3dUI();
      document.getElementById("tiles3dUrlForm").reset();
      document.getElementById("tiles3dModal").classList.add("hidden");
      setViewMode("3d_tiles");
      tiles3dCtrl?.loadTileset(getActiveTileset3d(), true);
      showToast("已挂载远程 3D Tiles 数据源", "ok");
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  });

  // 3D 实景工具栏与热替换弹窗事件
  document.getElementById("scene3dModelSelect")?.addEventListener("change", (e) => {
    const id = e.target.value;
    const m = (state.models3d?.models || []).find((x) => x.id === id);
    if (m) {
      state.models3d.active_model_id = id;
      scene3dCtrl?.loadModel(m, true);
    }
  });
  document.getElementById("btnScene3dLandmarks")?.addEventListener("click", (e) => {
    const on = scene3dCtrl?.toggleLandmarks();
    e.currentTarget.classList.toggle("active", Boolean(on));
  });
  document.getElementById("btnScene3dGrid")?.addEventListener("click", (e) => {
    const on = scene3dCtrl?.toggleGrid();
    e.currentTarget.classList.toggle("active", Boolean(on));
  });
  document.getElementById("btnScene3dReset")?.addEventListener("click", () => scene3dCtrl?.resetCamera());
  document.getElementById("btnScene3dFocusSel")?.addEventListener("click", () => scene3dCtrl?.flyToSelected());

  document.getElementById("btnOpenModel3dModal")?.addEventListener("click", () => {
    document.getElementById("model3dError").classList.add("hidden");
    populateModels3dUI();
    bringModalToFront(document.getElementById("model3dModal"));
  });
  document.getElementById("btnCloseModel3d")?.addEventListener("click", () =>
    document.getElementById("model3dModal").classList.add("hidden")
  );
  document.getElementById("btnCancelModel3d")?.addEventListener("click", () =>
    document.getElementById("model3dModal").classList.add("hidden")
  );
  document.getElementById("model3dUploadForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("model3dError");
    const btn = document.getElementById("btnSubmitModel3d");
    const file = document.getElementById("m3dFile")?.files?.[0];
    errEl.classList.add("hidden");
    if (!file) return;
    btn.disabled = true;
    btn.textContent = "正在上传三维模型...";
    try {
      const fd = new FormData();
      fd.append("model", file);
      fd.append("name", document.getElementById("m3dName").value.trim());
      fd.append("region", document.getElementById("m3dRegion").value.trim() || "湘潭大学");
      fd.append("anchor_lon", document.getElementById("m3dLon").value || "112.8502");
      fd.append("anchor_lat", document.getElementById("m3dLat").value || "27.8855");
      fd.append("scale", document.getElementById("m3dScale").value || "1.0");
      fd.append("rotation_y_deg", document.getElementById("m3dRotY").value || "0");
      fd.append("set_active", "1");
      state.models3d = await apiFetch("/api/models3d/upload", { method: "POST", body: fd });
      populateModels3dUI();
      document.getElementById("model3dUploadForm").reset();
      document.getElementById("model3dModal").classList.add("hidden");
      setViewMode("3d_scene");
      scene3dCtrl?.loadModel(getActiveModel3d(), true);
      showToast("真实三维模型上传并热替换成功！", "ok");
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btn.textContent = "上传并替换当前三维实景";
    }
  });

  document.getElementById("btnBaseGaodeSat").addEventListener("click", () => switchBasemap("gaode_sat"));
  document.getElementById("btnBaseGaode").addEventListener("click", () => switchBasemap("gaode"));
  document.getElementById("btnBaseEsri").addEventListener("click", () => switchBasemap("esri"));
  document.getElementById("btnLocateAll").addEventListener("click", locateAllFeatures);
  document.getElementById("btnLocateSelected").addEventListener("click", locateSelectedRecord);

  // 分色模式切换（同步更新左下角动态图例）
  document.getElementById("btnColorType").addEventListener("click", () => {
    state.colorMode = "type";
    document.getElementById("btnColorType").classList.add("active");
    document.getElementById("btnColorDevice").classList.remove("active");
    renderMapLegend();
    render2dFeatures(false);
    if (state.viewMode === "3d") render3dCube();
    if (state.viewMode === "3d_scene") scene3dCtrl?.syncOverlays();
    if (state.viewMode === "3d_tiles") tiles3dCtrl?.syncOverlays();
  });
  document.getElementById("btnColorDevice").addEventListener("click", () => {
    state.colorMode = "device";
    document.getElementById("btnColorDevice").classList.add("active");
    document.getElementById("btnColorType").classList.remove("active");
    renderMapLegend();
    render2dFeatures(false);
    if (state.viewMode === "3d") render3dCube();
    if (state.viewMode === "3d_scene") scene3dCtrl?.syncOverlays();
    if (state.viewMode === "3d_tiles") tiles3dCtrl?.syncOverlays();
  });

  // 测量工具与主地图选点批处理 / 完整航线开关
  document.getElementById("btnSelectBox").addEventListener("click", () => {
    if (state.viewMode !== "2d") document.getElementById("btnView2d").click();
    toggleSelectBoxMode();
  });
  document.getElementById("btnSelectClick").addEventListener("click", () => {
    if (state.viewMode !== "2d") document.getElementById("btnView2d").click();
    toggleSelectClickMode();
  });
  document.getElementById("btnToggleFullTrack").addEventListener("click", (e) => {
    state.showFullTrack = !state.showFullTrack;
    e.currentTarget.classList.toggle("active", state.showFullTrack);
    render2dFeatures(false);
    if (state.viewMode === "3d") render3dCube();
    if (state.viewMode === "3d_scene") scene3dCtrl?.syncOverlays();
    if (state.viewMode === "3d_tiles") tiles3dCtrl?.syncOverlays();
  });
  document.getElementById("btnToggleCluster")?.addEventListener("click", (e) => {
    state.clusterEnabled = !state.clusterEnabled;
    e.currentTarget.classList.toggle("active", state.clusterEnabled);
    render2dFeatures(false);
    showToast(state.clusterEnabled ? "已开启地图点聚合模式" : "已切换为全量高精度点位显示", "info");
  });
  document.getElementById("btnListSelectAll").addEventListener("click", () => {
    if (!state.items.length) return;
    const allPicked = state.items.every((it) => state.batchSelectedCodes.has(it.record_code));
    if (allPicked) {
      state.items.forEach((it) => state.batchSelectedCodes.delete(it.record_code));
    } else {
      state.items.forEach((it) => state.batchSelectedCodes.add(it.record_code));
    }
    renderBatchSelection();
  });
  document.getElementById("btnBatchClear").addEventListener("click", () => {
    state.batchSelectedCodes.clear();
    renderBatchSelection();
  });
  document.getElementById("btnBatchExport").addEventListener("click", () => {
    const codes = Array.from(state.batchSelectedCodes);
    if (codes.length && !state.searchPending) exportGeoJson({ record_codes: codes }, "uav_selected_" + codes.length + ".geojson");
  });
  document.getElementById("btnBatchDelete").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const codes = Array.from(state.batchSelectedCodes);
    if (!codes.length || btn.disabled) return;
    if (!confirm(`确认永久删除当前选中的 ${codes.length} 条巡检记录？此操作不可撤销！`)) return;
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/inspections/batch-delete", {
        method: "POST",
        jsonBody: { record_codes: codes },
      });
      if (codes.includes(state.selectedCode)) clearSelection();
      for (const code of codes) state.batchSelectedCodes.delete(code);
      await loadInitialData(true);
      showToast(`已删除 ${res.deleted_count} 条巡检记录`, "ok");
    } catch (err) {
      showToast("批量删除失败：" + err.message, "err");
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById("btnBatchEdit").addEventListener("click", () => {
    const cnt = state.batchSelectedCodes.size;
    if (!cnt) return;
    document.getElementById("batchEditForm").reset();
    document.getElementById("beMissionId").value = "__keep__";
    document.getElementById("beDeviceId").value = "__keep__";
    document.getElementById("beDataType").value = "__keep__";
    document.getElementById("batchEditCountHint").textContent = `${cnt} 条`;
    document.getElementById("batchEditError").classList.add("hidden");
    bringModalToFront(document.getElementById("batchEditModal"));
  });
  document.getElementById("btnCloseBatchEdit").addEventListener("click", () =>
    document.getElementById("batchEditModal").classList.add("hidden")
  );
  document.getElementById("btnCancelBatchEdit").addEventListener("click", () =>
    document.getElementById("batchEditModal").classList.add("hidden")
  );
  document.getElementById("batchEditForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errBox = document.getElementById("batchEditError");
    errBox.classList.add("hidden");
    const codes = Array.from(state.batchSelectedCodes);
    const updates = {};
    const misV = document.getElementById("beMissionId").value;
    if (misV !== "__keep__") updates.mission_id = misV;
    const devV = document.getElementById("beDeviceId").value;
    if (devV !== "__keep__") updates.device_id = Number(devV);
    const typV = document.getElementById("beDataType").value;
    if (typV !== "__keep__") updates.data_type = typV;
    const inspV = document.getElementById("beInspector").value.trim();
    if (inspV) updates.inspector = inspV;
    const altV = document.getElementById("beRelAlt").value;
    if (altV !== "") updates.relative_altitude = Number(altV);

    try {
      await apiFetch("/api/inspections/batch-update", {
        method: "POST",
        jsonBody: { record_codes: codes, updates },
      });
      document.getElementById("batchEditModal").classList.add("hidden");
      await loadInitialData(true);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
    }
  });

  document.getElementById("btnMeasureDist").addEventListener("click", () => {
    setMeasureMode(state.measureMode === "distance" ? null : "distance", true);
  });
  document.getElementById("btnMeasureArea").addEventListener("click", () => {
    setMeasureMode(state.measureMode === "area" ? null : "area", true);
  });
  document.getElementById("btnClearMeasure").addEventListener("click", () => setMeasureMode(null, true));

  // 3D 控制
  document.getElementById("btnZAlt").addEventListener("click", () => {
    state.zMode3d = "alt";
    document.getElementById("btnZAlt").classList.add("active");
    document.getElementById("btnZTime").classList.remove("active");
    render3dCube();
  });
  document.getElementById("btnZTime").addEventListener("click", () => {
    state.zMode3d = "time";
    document.getElementById("btnZTime").classList.add("active");
    document.getElementById("btnZAlt").classList.remove("active");
    render3dCube();
  });
  document.getElementById("btnToggle3dBasemap").addEventListener("click", (e) => {
    state.show3dBasemap = !state.show3dBasemap;
    e.currentTarget.classList.toggle("active", state.show3dBasemap);
    render3dCube();
  });
  document.getElementById("btnReset3d").addEventListener("click", () => {
    cam3d.yaw = 0.72;
    cam3d.pitch = 0.45;
    cam3d.zoom = 1.0;
    render3dCube();
  });

  // 检索与下拉即时联动（切换项目自动飞往该项目区域）
  document.getElementById("btnSearch").addEventListener("click", () => runSearch(true));
  ["fDataType", "fDeviceId"].forEach((id) => {
    document.getElementById(id).addEventListener("change", () => runSearch(false));
  });
  document.getElementById("fMissionId").addEventListener("change", () => runSearch(true));
  document.getElementById("fKeyword").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runSearch(true);
  });

  document.getElementById("btnToggleCoordInput").addEventListener("click", () => {
    document.getElementById("coordBboxPanel").classList.toggle("hidden");
  });
  document.getElementById("btnApplyCoordBbox").addEventListener("click", () => {
    const x1 = Number(document.getElementById("bMinLon").value);
    const x2 = Number(document.getElementById("bMaxLon").value);
    const y1 = Number(document.getElementById("bMinLat").value);
    const y2 = Number(document.getElementById("bMaxLat").value);
    if ([x1, x2, y1, y2].some((v) => Number.isNaN(v) || v === 0)) {
      showToast("请填写完整的 WGS84 经纬度范围", "warn");
      return;
    }
    ++spatialSeq;
    state.bbox = [x1, y1, x2, y2];
    state.polygon = null;
    state.spatialLabel = "坐标范围";
    updateSpatialUI();
    runSearch(true);
  });

  document.getElementById("btnReset").addEventListener("click", () => {
    ["fStartTime", "fEndTime", "fMinAlt", "fMaxAlt", "fKeyword", "bMinLon", "bMaxLon", "bMinLat", "bMaxLat"].forEach(
      (id) => (document.getElementById(id).value = "")
    );
    ++spatialSeq;
    document.getElementById("fDataType").value = "all";
    document.getElementById("fDeviceId").value = "all";
    document.getElementById("fMissionId").value = "all";
    state.bbox = null;
    state.polygon = null;
    state.spatialLabel = "";
    updateSpatialUI();
    runSearch(true);
  });

  document.getElementById("btnBoxSelect").addEventListener("click", () => {
    if (state.viewMode !== "2d") document.getElementById("btnView2d").click();
    toggleBoxMode();
  });
  document.getElementById("btnClearSpatial").addEventListener("click", () => {
    ++spatialSeq;
    state.bbox = null;
    state.polygon = null;
    state.spatialLabel = "";
    updateSpatialUI();
    runSearch(true);
  });

  // 导入 KML / KMZ / GeoJSON 边界
  const boundaryInput = document.getElementById("boundaryFileInput");
  document.getElementById("btnImportBoundary").addEventListener("click", () => boundaryInput.click());
  boundaryInput.addEventListener("change", async () => {
    if (!boundaryInput.files.length) return;
    const fd = new FormData();
    fd.append("file", boundaryInput.files[0]);
    boundaryInput.value = "";
    const request = ++spatialSeq;
    try {
      const parsed = await apiFetch("/api/spatial/parse-boundary", { method: "POST", body: fd });
      if (request !== spatialSeq) return;
      state.polygon = parsed.polygon;
      state.bbox = null;
      state.spatialLabel = parsed.name;
      updateSpatialUI();
      if (state.viewMode !== "2d") document.getElementById("btnView2d").click();
      await runSearch(true);
    } catch (err) {
      if (request === spatialSeq) showToast("边界文件导入失败：" + err.message, "err");
    }
  });

  // 导出 GeoJSON：筛选点与其完整项目巡检点连线由后端分层输出。
  document.getElementById("btnExportGeoJson").addEventListener("click", () => {
    if (!state.searchPending) exportGeoJson(buildSearchFilters(), "uav_inspections_export.geojson");
  });

  // 巡飞回放条与键盘左右切换
  document.getElementById("btnPrevPoint").addEventListener("click", () => stepSelection(-1));
  document.getElementById("btnNextPoint").addEventListener("click", () => stepSelection(1));
  document.getElementById("btnPlayFlight").addEventListener("click", startFlightPlayback);
  document.getElementById("playSpeed").addEventListener("change", () => {
    if (state.playTimer) {
      stopFlightPlayback();
      startFlightPlayback();
    }
  });
  document.getElementById("flightSlider").addEventListener("input", (e) => {
    stopFlightPlayback();
    const idx = Number(e.target.value);
    if (state.items[idx]) selectRecord(state.items[idx].record_code, "follow");
  });

  window.addEventListener("keydown", (e) => {
    const modalIds = [
      "tiles3dModal",
      "model3dModal",
      "compareModal",
      "lightboxModal",
      "videoVisionModal",
      "reportCenterModal",
      "manageModal",
      "statsModal",
      "batchEditModal",
      "projectModal",
      "createModal",
      "editModal",
    ];
    const openModals = modalIds
      .map((id) => document.getElementById(id))
      .filter((el) => el && !el.classList.contains("hidden"));

    if (e.key === "Escape") {
      if (openModals.length) {
        openModals.sort((a, b) => (Number(b.style.zIndex) || 2000) - (Number(a.style.zIndex) || 2000));
        const top = openModals[0];
        if (top.id === "createModal" && uploading) return;
        if (top.id === "projectModal" && projectSubmitting) return;
        if (top.id === "editModal") closeEditModal();
        else if (top.id === "videoVisionModal") {
          document.getElementById("vvOrigVideo")?.pause();
          document.getElementById("vvDetVideo")?.pause();
          top.classList.add("hidden");
        } else {
          top.classList.add("hidden");
        }
      }
      return;
    }

    if (editContext || openModals.some((m) => m.id !== "lightboxModal")) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (e.key === "ArrowLeft") stepSelection(-1);
    else if (e.key === "ArrowRight") stepSelection(1);
  });

  // 视频播放时间联动轨迹点
  document.getElementById("btnVidModeProp").addEventListener("click", () => {
    state.videoTrackMode = "prop";
    document.getElementById("btnVidModeProp").classList.add("active");
    document.getElementById("btnVidModeCoord").classList.remove("active");
  });
  document.getElementById("btnVidModeCoord").addEventListener("click", () => {
    state.videoTrackMode = "coord";
    document.getElementById("btnVidModeCoord").classList.add("active");
    document.getElementById("btnVidModeProp").classList.remove("active");
  });
  document.getElementById("previewVideo").addEventListener("timeupdate", (e) => {
    const detail = state.selectedDetail;
    if (!detail || !detail.track_points || !detail.track_points.length || !map2d) return;
    const video = e.target;
    const pts = detail.track_points;
    let target = pts[0];
    if (state.videoTrackMode === "prop" && video.duration > 0) {
      const ratio = video.currentTime / video.duration;
      target = pts[Math.min(pts.length - 1, Math.floor(ratio * (pts.length - 1)))];
    } else {
      target = pts.reduce((best, p) => (Math.abs(p.offset_sec - video.currentTime) < Math.abs(best.offset_sec - video.currentTime) ? p : best), pts[0]);
    }
    const ll = toDisplayLatLng(target.longitude, target.latitude);
    if (!dronePulseMarker) {
      dronePulseMarker = L.circleMarker(ll, { renderer: canvasRenderer, radius: 8, color: "#fff", fillColor: "#22c55e", fillOpacity: 1 }).addTo(trackLayerGroup);
    } else {
      dronePulseMarker.setLatLng(ll);
    }
  });

  // 统计弹窗
  document.getElementById("btnOpenStats").addEventListener("click", () => {
    renderStatsModal();
    bringModalToFront(document.getElementById("statsModal"));
  });
  document.getElementById("btnCloseStats").addEventListener("click", () =>
    document.getElementById("statsModal").classList.add("hidden")
  );

  // 看图灯箱与双图卷帘对比
  document.getElementById("previewImg").addEventListener("click", openLightboxForCurrent);
  document.getElementById("btnOpenLightbox").addEventListener("click", openLightboxForCurrent);
  document.getElementById("btnOpenCompare")?.addEventListener("click", () => {
    const item = state.selectedDetail;
    if (!item || item.data_type === "video") return;
    if (state.currentDetectedMediaUrl) {
      compareModalCtrl.open({
        title: `原图 vs 检测标注图卷帘对比 · ${item.record_code}`,
        leftUrl: state.currentRawMediaUrl,
        leftLabel: `原始影像 (${item.file_name})`,
        rightUrl: state.currentDetectedMediaUrl,
        rightLabel: "目标/病害检测标注图",
      });
      return;
    }
    const idx = state.items.findIndex((x) => x.record_code === item.record_code);
    const peer = state.items[idx > 0 ? idx - 1 : idx + 1];
    if (peer && peer.data_type !== "video") {
      compareModalCtrl.open({
        title: `多期/相邻点位卷帘对比 · ${item.record_code} vs ${peer.record_code}`,
        leftUrl: state.currentRawMediaUrl,
        leftLabel: `${item.record_code} (${item.capture_time.slice(0, 19)})`,
        rightUrl: encodeMediaRelPath(peer.media_path),
        rightLabel: `${peer.record_code} (${peer.capture_time.slice(0, 19)})`,
      });
    } else {
      showToast("当前记录暂无检测标注图或可对比的相邻照片", "warn");
    }
  });
  document.getElementById("btnLightPrev").addEventListener("click", () => stepSelection(-1));
  document.getElementById("btnLightNext").addEventListener("click", () => stepSelection(1));
  document.getElementById("btnCloseLightbox").addEventListener("click", () =>
    document.getElementById("lightboxModal").classList.add("hidden")
  );

  // 登录与退出
  document.getElementById("btnToggleLoginPass")?.addEventListener("click", (e) => {
    const passEl = document.getElementById("loginPass");
    const showing = passEl.type === "text";
    passEl.type = showing ? "password" : "text";
    e.currentTarget.textContent = showing ? "显示" : "隐藏";
  });
  document.querySelectorAll(".quick-accounts button").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("loginUser").value = btn.dataset.u;
      document.getElementById("loginPass").value = btn.dataset.p;
      document.getElementById("loginForm").requestSubmit();
    });
  });
  document.getElementById("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errBox = document.getElementById("loginError");
    errBox.classList.add("hidden");
    try {
      const data = await apiFetch("/api/auth/login", {
        method: "POST",
        jsonBody: {
          username: document.getElementById("loginUser").value,
          password: document.getElementById("loginPass").value,
        },
      });
      state.token = data.token;
      state.user = data;
      sessionStorage.setItem("uav_token", data.token);
      updateAuthUI();
      await loadInitialData();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
    }
  });
  document.getElementById("btnLogout").addEventListener("click", async () => {
    const oldToken = state.token;
    state.token = "";
    state.user = null;
    ++workspaceSeq;
    ++searchSeq;
    state.searchPending = false;
    stopFlightPlayback();
    stopVvPolling();
    closeAllOverlayModals();
    clearSelection();
    sessionStorage.removeItem("uav_token");
    updateAuthUI();
    bringModalToFront(document.getElementById("loginModal"));
    if (oldToken) {
      fetch("/api/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${oldToken}` },
      }).catch(() => {});
    }
  });

  // 新建巡检项目弹窗（支持建项时直接选择并导入巡检视频 + 地图取点 + 先校验后建项）
  let projectOpenSource = "sidebar"; // "sidebar" | "create" | "manage"
  let projectSubmitting = false;
  let pickingProjectCoord = false;
  const pVideoFilesInput = document.getElementById("pVideoFiles");
  const pVideoMetaRow = document.getElementById("pVideoMetaRow");

  const formatLocalDatetimeValue = (d = new Date()) => {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };

  document.getElementById("btnPickProjectCoord")?.addEventListener("click", () => {
    if (!map2d) return;
    if (state.viewMode !== "2d") document.getElementById("btnView2d").click();
    pickingProjectCoord = true;
    document.getElementById("projectModal").classList.add("hidden");
    showToast("请在地图上点击一次以拾取视频关联坐标", "info", 4000);
    map2d.once("click", (ev) => {
      if (!pickingProjectCoord) return;
      pickingProjectCoord = false;
      const [wLon, wLat] = isGcjBasemap() ? gcj02ToWgs84(ev.latlng.lng, ev.latlng.lat) : [ev.latlng.lng, ev.latlng.lat];
      document.getElementById("pVideoLon").value = wLon.toFixed(6);
      document.getElementById("pVideoLat").value = wLat.toFixed(6);
      bringModalToFront(document.getElementById("projectModal"));
      showToast(`已拾取坐标：${wLon.toFixed(6)}, ${wLat.toFixed(6)}`, "ok");
    });
  });

  pVideoFilesInput?.addEventListener("change", () => {
    const files = Array.from(pVideoFilesInput.files || []);
    if (!files.length) {
      pVideoMetaRow?.classList.add("hidden");
      return;
    }
    pVideoMetaRow?.classList.remove("hidden");
    const lonEl = document.getElementById("pVideoLon");
    const latEl = document.getElementById("pVideoLat");
    const altEl = document.getElementById("pVideoAlt");
    const timeEl = document.getElementById("pVideoTime");
    if (!lonEl.value || !latEl.value) {
      let defLon = 112.8505;
      let defLat = 27.8855;
      if (map2d) {
        const c = map2d.getCenter();
        if (isGcjBasemap()) {
          const [wLon, wLat] = gcj02ToWgs84(c.lng, c.lat);
          defLon = wLon;
          defLat = wLat;
        } else {
          defLon = c.lng;
          defLat = c.lat;
        }
      }
      lonEl.value = defLon.toFixed(6);
      latEl.value = defLat.toFixed(6);
    }
    if (!altEl.value) altEl.value = "80";
    if (!timeEl.value) timeEl.value = formatLocalDatetimeValue();
  });

  const openProjectModal = (source = "sidebar") => {
    if (projectSubmitting) return;
    projectOpenSource = source;
    document.getElementById("pName").value = "";
    document.getElementById("pArea").value = "";
    document.getElementById("pInspector").value = state.user?.real_name || "系统管理员";
    if (pVideoFilesInput) pVideoFilesInput.value = "";
    pVideoMetaRow?.classList.add("hidden");
    document.getElementById("pVideoLon").value = "";
    document.getElementById("pVideoLat").value = "";
    document.getElementById("pVideoAlt").value = "80";
    document.getElementById("pVideoTime").value = "";
    document.getElementById("pVideoAutoDetect").checked = false;
    document.getElementById("projectError").classList.add("hidden");
    bringModalToFront(document.getElementById("projectModal"));
  };
  const closeProjectModal = () => {
    if (projectSubmitting) return;
    document.getElementById("projectModal").classList.add("hidden");
  };
  document.getElementById("btnOpenProject").addEventListener("click", () => openProjectModal("sidebar"));
  document.getElementById("btnQuickNewProject").addEventListener("click", () => openProjectModal("create"));
  document.getElementById("btnManageNewProject").addEventListener("click", () => openProjectModal("manage"));
  document.getElementById("btnCloseProject").addEventListener("click", closeProjectModal);
  document.getElementById("btnCancelProject").addEventListener("click", closeProjectModal);
  document.getElementById("projectForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (projectSubmitting) return;
    const errBox = document.getElementById("projectError");
    const submitBtn = document.getElementById("btnSubmitProject");
    errBox.classList.add("hidden");
    const videoFiles = Array.from(pVideoFilesInput?.files || []);
    const autoDetect = Boolean(document.getElementById("pVideoAutoDetect")?.checked);
    const devId = Number(document.getElementById("pDeviceId").value);
    const inspector = document.getElementById("pInspector").value.trim();

    // 建项前先完整校验视频坐标、航高与体积，避免失败遗留空项目
    let baseLon = 112.8505;
    let baseLat = 27.8855;
    let baseAlt = 80;
    let baseTime = formatLocalDatetimeValue();
    if (videoFiles.length) {
      baseLon = Number(document.getElementById("pVideoLon").value.trim() || "112.8505");
      baseLat = Number(document.getElementById("pVideoLat").value.trim() || "27.8855");
      baseAlt = Number(document.getElementById("pVideoAlt").value.trim() || "80");
      baseTime = document.getElementById("pVideoTime").value.trim() || formatLocalDatetimeValue();
      if (!Number.isFinite(baseLon) || baseLon < -180 || baseLon > 180 || !Number.isFinite(baseLat) || baseLat < -90 || baseLat > 90) {
        errBox.textContent = "视频关联经纬度超出有效范围（经度 -180~180，纬度 -90~90）";
        errBox.classList.remove("hidden");
        return;
      }
      if (!Number.isFinite(baseAlt) || baseAlt <= 0 || baseAlt > 5000) {
        errBox.textContent = "视频相对航高必须大于 0 且不超过 5000 米";
        errBox.classList.remove("hidden");
        return;
      }
      const oversized = videoFiles.find((f) => f.size > 256 * 1024 * 1024);
      if (oversized) {
        errBox.textContent = `视频「${oversized.name}」超过 256 MB 上限，请裁剪后导入`;
        errBox.classList.remove("hidden");
        return;
      }
    }

    projectSubmitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = videoFiles.length ? "正在创建项目并导入视频..." : "正在创建...";
    try {
      const created = await apiFetch("/api/missions", {
        method: "POST",
        jsonBody: {
          mission_name: document.getElementById("pName").value.trim(),
          area_name: document.getElementById("pArea").value.trim(),
          device_id: devId,
          inspector,
          source_type: document.getElementById("pSourceType").value,
        },
      });

      const uploadedVideos = [];
      const uploadFailures = [];
      if (videoFiles.length) {
        for (let i = 0; i < videoFiles.length; i++) {
          submitBtn.textContent = `正在导入视频 ${i + 1} / ${videoFiles.length}...`;
          // 同一项目多视频给予极小经度微偏移（~8m），防止多点完全重叠无法点击
          const offsetLon = (baseLon + i * 0.00008).toFixed(6);
          const fd = new FormData();
          fd.append("file", videoFiles[i]);
          fd.append("mission_id", String(created.id));
          fd.append("device_id", String(devId));
          fd.append("data_type", "video");
          fd.append("inspector", inspector);
          fd.append("longitude", offsetLon);
          fd.append("latitude", baseLat.toFixed(6));
          fd.append("relative_altitude", String(baseAlt));
          fd.append("capture_time", baseTime);
          try {
            const rec = await apiFetch("/api/inspections", { method: "POST", body: fd });
            uploadedVideos.push(rec);
          } catch (vErr) {
            uploadFailures.push(`${videoFiles[i].name}: ${vErr.message}`);
          }
        }
      }

      document.getElementById("projectModal").classList.add("hidden");
      await loadInitialData(true);
      if (projectOpenSource === "create") {
        document.getElementById("cMissionId").value = String(created.id);
      } else if (projectOpenSource === "manage") {
        renderManageMissions();
        setManageFeedback(
          uploadedVideos.length
            ? `已创建项目「${created.mission_name}」并导入 ${uploadedVideos.length} 个视频`
            : `已创建项目「${created.mission_name}」`,
          true
        );
      } else {
        document.getElementById("fMissionId").value = String(created.id);
        await runSearch(true);
        if (uploadedVideos.length) {
          await selectRecord(uploadedVideos[0].record_code, true);
        }
      }
      if (uploadFailures.length) {
        showToast("项目已创建，部分视频导入失败：" + uploadFailures.join("；"), "warn", 5500);
      } else {
        showToast(
          uploadedVideos.length
            ? `已创建项目「${created.mission_name}」并导入 ${uploadedVideos.length} 个视频`
            : `已创建项目「${created.mission_name}」`,
          "ok"
        );
      }
      if (autoDetect && uploadedVideos.length) {
        await startVideoJobFromRecord(uploadedVideos[0].record_code);
      }
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
    } finally {
      projectSubmitting = false;
      submitBtn.disabled = false;
      submitBtn.textContent = "创建项目";
    }
  });

  // 数据录入弹窗（支持单张自动探测多机型 XMP/EXIF 元数据 + 多选批量入库）
  const setMetaStatus = (msg, cls = "") => {
    const box = document.getElementById("cMetaStatus");
    box.className = `meta-detect-box full-span${cls ? " " + cls : ""}`;
    box.textContent = msg;
    box.classList.remove("hidden");
  };

  const createForm = document.getElementById("createForm");
  const fileInput = document.getElementById("cFile");
  const trackFileInput = document.getElementById("cTrackFile");
  const submitCreate = document.getElementById("btnSubmitCreate");
  const createModal = document.getElementById("createModal");
  const fileFields = ["cLon", "cLat", "cRelAlt", "cPitch", "cCaptureTime", "cDataType", "cDeviceId"];
  let metadataGeneration = 0;
  let metadataController = null;
  let uploading = false;

  function invalidateMetadata() {
    ++metadataGeneration;
    metadataController?.abort();
    metadataController = null;
    if (!uploading) submitCreate.disabled = false;
  }

  document.getElementById("btnOpenCreate").addEventListener("click", () => {
    if (uploading) return;
    invalidateMetadata();
    createForm.reset();
    document.getElementById("cMetaStatus").classList.add("hidden");
    document.getElementById("cInspector").value = state.user?.real_name || "系统管理员";
    const curMis = document.getElementById("fMissionId").value;
    if (curMis && curMis !== "all") {
      document.getElementById("cMissionId").value = curMis;
    } else if (state.missions.length) {
      document.getElementById("cMissionId").value = String(state.missions[0].id);
    }
    document.getElementById("createError").classList.add("hidden");
    bringModalToFront(createModal);
  });
  const closeCreate = () => {
    if (uploading) return;
    invalidateMetadata();
    createModal.classList.add("hidden");
  };
  document.getElementById("btnCloseCreate").addEventListener("click", closeCreate);
  document.getElementById("btnCancelCreate").addEventListener("click", closeCreate);

  fileInput.addEventListener("change", async () => {
    if (uploading) return;
    invalidateMetadata();
    const gen = metadataGeneration;
    const files = Array.from(fileInput.files || []);
    // File-scoped values never survive replacing the selected file(s).
    for (const id of fileFields) document.getElementById(id).value = "";
    document.getElementById("createError").classList.add("hidden");
    if (!files.length) {
      document.getElementById("cMetaStatus").classList.add("hidden");
      return;
    }
    if (files.length > 1) {
      setMetaStatus("已选择 " + files.length + " 个文件。逐张识别类型、设备、坐标和时间；缺少证据的文件不会用上一张的值，需按提示单独补录。");
      return;
    }
    const f = files[0];
    if (!/\.(jpe?g|png)$/i.test(f.name)) {
      if (/\.(mp4|avi|mov|mkv|webm)$/i.test(f.name)) document.getElementById("cDataType").value = "video";
      setMetaStatus("已选择 " + f.name + "，请手动补充并核对经纬度、设备和拍摄时间。", "warn");
      return;
    }
    setMetaStatus("正在读取当前照片的空间、相机型号与姿态元数据…");
    const controller = new AbortController();
    metadataController = controller;
    submitCreate.disabled = true;
    const deadline = setTimeout(() => controller.abort(), 20000);
    const isCurrent = () => gen === metadataGeneration && fileInput.files[0] === f;
    try {
      const fd = new FormData();
      fd.append("file", f);
      const meta = await apiFetch("/api/media/inspect", { method: "POST", body: fd, signal: controller.signal });
      if (!isCurrent()) return;
      const values = {
        cLon: meta.longitude, cLat: meta.latitude,
        cRelAlt: meta.relative_altitude, cPitch: meta.gimbal_pitch,
        cCaptureTime: meta.capture_time?.replace(" ", "T"),
        cDataType: meta.data_type, cDeviceId: meta.suggested_device_id,
      };
      for (const [id, value] of Object.entries(values)) {
        const el = document.getElementById(id);
        if (!el.value && value != null) el.value = value;
      }
      const missing = [];
      if (!meta.has_gps) missing.push("经纬度");
      if (!meta.data_type) missing.push("数据类型");
      if (!meta.suggested_device_id) missing.push("设备");
      if (!meta.capture_time) missing.push("拍摄时间");
      if (meta.relative_altitude != null && meta.relative_altitude <= 0) missing.push("库只接受大于 0 的相对航高，请核对原始记录");
      setMetaStatus(
        missing.length
          ? "请核对或手动填写：" + missing.join("、") + "（" + meta.parse_source + "）"
          : "已读取 " + meta.parse_source + "；航高 " + (meta.relative_altitude ?? "未记录") + " m，拍摄 " + meta.capture_time + "。",
        missing.length ? "warn" : "ok"
      );
    } catch (err) {
      if (isCurrent()) setMetaStatus("元数据探测未完成，请核对并人工填写：" + err.message, "warn");
    } finally {
      clearTimeout(deadline);
      if (isCurrent()) {
        metadataController = null;
        submitCreate.disabled = false;
      }
    }
  });

  createForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (uploading || metadataController || state.user?.role !== "admin" || !createForm.checkValidity()) return;
    const errBox = document.getElementById("createError");
    errBox.classList.add("hidden");
    const files = Array.from(fileInput.files || []);
    if (!files.length) return;
    // Capture the form once so async batch uploads cannot mix different projects.
    const value = (id) => document.getElementById(id).value;
    const fields = { mission_id: value("cMissionId"), inspector: value("cInspector") };
    if (files.length === 1) {
      Object.assign(fields, {
        data_type: value("cDataType"), device_id: value("cDeviceId"), capture_time: value("cCaptureTime"),
        longitude: value("cLon"), latitude: value("cLat"), relative_altitude: value("cRelAlt"), gimbal_pitch: value("cPitch"),
      });
    }
    uploading = true;
    submitCreate.disabled = true;
    fileInput.disabled = true;
    const failures = [];
    let processed = 0;
    let lastCreated = null;
    try {
      for (let i = 0; i < files.length; i++) {
        if (files.length > 1) submitCreate.textContent = "正在导入 " + (i + 1) + " / " + files.length + "…";
        const fd = new FormData();
        fd.append("file", files[i]);
        if (files.length === 1 && trackFileInput?.files?.length) {
          fd.append("track_file", trackFileInput.files[0]);
        }
        Object.entries(fields).forEach(([key, val]) => { if (val !== "") fd.append(key, val); });
        try {
          lastCreated = await apiFetch("/api/inspections", { method: "POST", body: fd });
          ++processed;
        } catch (err) {
          failures.push(files[i].name + "：" + err.message);
        }
      }
      if (failures.length) {
        if (files.length > 1) fileInput.value = "";
        errBox.textContent = "成功 " + processed + " / " + files.length + "。失败：" + failures.join("；") +
          (files.length > 1 ? "。请仅对失败文件核对后单独补录，不要重复提交成功文件。" : "");
        errBox.classList.remove("hidden");
      } else {
        createModal.classList.add("hidden");
        createForm.reset();
      }
      if (processed) {
        try {
          await loadInitialData(true);
          if (lastCreated && !failures.length && state.itemsByCode.has(lastCreated.record_code)) {
            await selectRecord(lastCreated.record_code, true);
          }
        } catch (err) {
          alert("入库已完成，列表刷新失败：请重新检索，不要重复上传。");
        }
      }
    } finally {
      uploading = false;
      submitCreate.disabled = false;
      fileInput.disabled = false;
      submitCreate.textContent = "校验并写入 SQL Server";
    }
  });

  // 编辑弹窗
  document.getElementById("btnEditRecord").addEventListener("click", openEditModal);
  document.getElementById("btnCloseEdit").addEventListener("click", closeEditModal);
  document.getElementById("btnCancelEdit").addEventListener("click", closeEditModal);
  document.getElementById("editForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const context = editContext;
    if (!context || state.user?.role !== "admin" || state.searchPending ||
        context.selection !== selectSeq || context.code !== state.selectedCode ||
        context.code !== state.selectedDetail?.record_code || !e.currentTarget.checkValidity()) return;
    const submit = e.currentTarget.querySelector('[type="submit"]');
    if (submit.disabled) return;
    const errBox = document.getElementById("editError");
    errBox.classList.add("hidden");
    submit.disabled = true;
    try {
      const eMis = document.getElementById("eMissionId").value;
      const alt = document.getElementById("eRelAlt").value;
      const pitch = document.getElementById("ePitch").value;
      const patch = {
        mission_id: eMis ? Number(eMis) : null,
        data_type: document.getElementById("eDataType").value,
        device_id: Number(document.getElementById("eDeviceId").value),
        capture_time: document.getElementById("eCaptureTime").value,
        inspector: document.getElementById("eInspector").value,
        longitude: Number(document.getElementById("eLon").value),
        latitude: Number(document.getElementById("eLat").value),
      };
      if (alt !== "") patch.relative_altitude = alt;
      if (pitch !== "") patch.gimbal_pitch = pitch;
      await apiFetch("/api/inspections/" + encodeURIComponent(context.code), {
        method: "PUT", jsonBody: patch,
      });
      if (editContext === context) {
        closeEditModal();
        await loadInitialData(true);
      }
    } catch (err) {
      if (editContext === context) {
        errBox.textContent = err.message;
        errBox.classList.remove("hidden");
      }
    } finally {
      if (editContext === context) submit.disabled = false;
    }
  });

  // 删除记录：确认与请求绑定同一条已加载详情。
  document.getElementById("btnDeleteRecord").addEventListener("click", async () => {
    const code = state.selectedDetail?.record_code;
    if (state.user?.role !== "admin" || !code || code !== state.selectedCode || state.searchPending) return;
    if (!confirm("确认删除巡检记录 " + code + "？")) return;
    try {
      await apiFetch("/api/inspections/" + encodeURIComponent(code), { method: "DELETE" });
      if (state.selectedCode === code) clearSelection();
      await loadInitialData(true);
      showToast(`已删除巡检记录 ${code}`, "ok");
    } catch (err) {
      showToast("删除失败：" + err.message, "err");
    }
  });

  // 删除当前历史报告
  document.getElementById("btnDeleteAiReport").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const code = state.selectedDetail?.record_code;
    const reportId = currentAiReportId;
    const seq = selectSeq;
    if (state.user?.role !== "admin" || !reportId || !code || code !== state.selectedCode || btn.disabled) return;
    if (!confirm("确认删除当前查看的这条分析报告？")) return;
    btn.disabled = true;
    try {
      await apiFetch("/api/ai/reports/" + reportId, { method: "DELETE" });
      if (selectSeq === seq) await selectRecord(code, false);
      showToast("历史报告已删除", "ok");
    } catch (err) {
      showToast("删除报告失败：" + err.message, "err");
    } finally {
      btn.disabled = false;
    }
  });

  // ============================================================================
  // 系统管理中心（项目 / 无人机设备 / 用户 完整增删改查）
  // ============================================================================
  let manageUsersCache = [];
  function setManageFeedback(msg = "", isSuccess = true) {
    const errEl = document.getElementById("manageError");
    const okEl = document.getElementById("manageSuccess");
    errEl.classList.add("hidden");
    okEl.classList.add("hidden");
    if (!msg) return;
    const target = isSuccess ? okEl : errEl;
    target.textContent = msg;
    target.classList.remove("hidden");
  }

  function switchManageTab(tab) {
    const map = {
      missions: ["tabManageMissions", "paneManageMissions"],
      devices: ["tabManageDevices", "paneManageDevices"],
      users: ["tabManageUsers", "paneManageUsers"],
    };
    Object.entries(map).forEach(([k, [btnId, paneId]]) => {
      document.getElementById(btnId).classList.toggle("active", k === tab);
      document.getElementById(paneId).classList.toggle("hidden", k !== tab);
    });
    setManageFeedback("");
    if (tab === "missions") renderManageMissions();
    else if (tab === "devices") renderManageDevices();
    else if (tab === "users") loadAndRenderManageUsers();
  }

  function renderManageMissions() {
    const tbody = document.getElementById("manageMissionsList");
    const devMap = new Map((state.devices || []).map((d) => [Number(d.id), d.model_name]));
    if (!state.missions.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center;">暂无项目</td></tr>';
      return;
    }
    tbody.innerHTML = state.missions
      .map((m) => {
        const span = m.start_time ? `${m.start_time.slice(0, 16)} ~ ${(m.end_time || "").slice(11, 16)}` : "暂无点位";
        return `
          <tr>
            <td><strong>${escapeHtml(m.mission_name)}</strong><div class="muted">${escapeHtml(m.mission_code)}</div></td>
            <td>${escapeHtml(m.area_name || "-")}</td>
            <td>${escapeHtml(devMap.get(Number(m.device_id)) || String(m.device_id))}</td>
            <td><strong>${m.record_count}</strong> 条</td>
            <td>${escapeHtml(span)}</td>
            <td style="white-space:nowrap;">
              <button type="button" class="btn btn-outline btn-xs" data-medit="${m.id}">编辑</button>
              <button type="button" class="btn btn-outline btn-xs" data-mmrk="${m.id}" title="导入大疆 RTK .MRK 航测曝光点文件">导入MRK</button>
              <button type="button" class="btn btn-danger btn-xs" data-mdel="${m.id}">删除</button>
            </td>
          </tr>`;
      })
      .join("");

    tbody.querySelectorAll("[data-medit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = state.missions.find((x) => Number(x.id) === Number(btn.dataset.medit));
        if (!m) return;
        document.getElementById("mEditId").value = String(m.id);
        document.getElementById("mEditName").value = m.mission_name || "";
        document.getElementById("mEditArea").value = m.area_name || "";
        document.getElementById("mEditDeviceId").value = String(m.device_id || "");
        document.getElementById("mEditInspector").value = m.inspector || "";
        document.getElementById("mEditSourceType").value = m.source_type || "manual";
        document.getElementById("missionEditForm").classList.remove("hidden");
      });
    });

    let pendingMrkMissionId = null;
    const mrkInput = document.getElementById("missionMrkInput");
    if (mrkInput && !mrkInput.dataset.bound) {
      mrkInput.dataset.bound = "1";
      mrkInput.addEventListener("change", async () => {
        const f = mrkInput.files?.[0];
        const mid = pendingMrkMissionId;
        mrkInput.value = "";
        if (!f || !mid) return;
        const fd = new FormData();
        fd.append("file", f);
        try {
          const res = await apiFetch(`/api/missions/${mid}/import-mrk`, { method: "POST", body: fd });
          await loadInitialData(true);
          renderManageMissions();
          setManageFeedback(`MRK 导入完成：解析 ${res.parsed_count} 点，新增入库 ${res.inserted} 条`, true);
        } catch (err) {
          setManageFeedback("导入 MRK 失败：" + err.message, false);
        }
      });
    }
    tbody.querySelectorAll("[data-mmrk]").forEach((btn) => {
      btn.addEventListener("click", () => {
        pendingMrkMissionId = Number(btn.dataset.mmrk);
        mrkInput?.click();
      });
    });

    tbody.querySelectorAll("[data-mdel]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const m = state.missions.find((x) => Number(x.id) === Number(btn.dataset.mdel));
        if (!m) return;
        if (!confirm(`确认删除巡检项目「${m.mission_name}」？`)) return;
        let cascade = false;
        if (Number(m.record_count) > 0) {
          cascade = confirm(
            `该项目下共有 ${m.record_count} 条巡检记录：\n\n点击【确定】＝ 连同该项目下照片一并级联删除\n点击【取消】＝ 仅删除项目，照片保留为“未归属独立数据”`
          );
        }
        try {
          const res = await apiFetch(`/api/missions/${m.id}?cascade=${cascade ? 1 : 0}`, { method: "DELETE" });
          document.getElementById("missionEditForm").classList.add("hidden");
          await loadInitialData(true);
          renderManageMissions();
          setManageFeedback(
            cascade
              ? `已级联删除项目「${m.mission_name}」及 ${res.affected_records} 条关联记录`
              : `已删除项目「${m.mission_name}」（原 ${res.affected_records} 条记录已保留为独立数据）`,
            true
          );
        } catch (err) {
          setManageFeedback(err.message, false);
        }
      });
    });
  }

  function resetDeviceForm() {
    document.getElementById("deviceForm").reset();
    document.getElementById("dEditId").value = "";
    document.getElementById("dMarkerColor").value = "#10b981";
    document.getElementById("btnDeviceSubmit").textContent = "＋ 添加设备";
    document.getElementById("btnDeviceCancelEdit").classList.add("hidden");
  }

  function renderManageDevices() {
    const tbody = document.getElementById("manageDevicesList");
    tbody.innerHTML = (state.devices || [])
      .map(
        (d) => `
        <tr>
          <td><strong>${escapeHtml(d.model_name)}</strong><div class="muted">${escapeHtml(d.description || "")}</div></td>
          <td><span class="color-swatch" style="background:${escapeHtml(d.marker_color)}"></span>${escapeHtml(d.marker_color)}</td>
          <td><div>${escapeHtml(d.camera_sn || "-")}</div><div class="muted">${escapeHtml(d.serial_number || "-")}</div></td>
          <td><strong>${d.record_count}</strong> 条</td>
          <td style="white-space:nowrap;">
            <button type="button" class="btn btn-outline btn-xs" data-dedit="${d.id}">编辑</button>
            <button type="button" class="btn btn-danger btn-xs" data-ddel="${d.id}">删除</button>
          </td>
        </tr>`
      )
      .join("");

    tbody.querySelectorAll("[data-dedit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const d = state.devices.find((x) => Number(x.id) === Number(btn.dataset.dedit));
        if (!d) return;
        document.getElementById("dEditId").value = String(d.id);
        document.getElementById("dModelName").value = d.model_name || "";
        document.getElementById("dSerialNumber").value = d.serial_number || "";
        document.getElementById("dCameraSn").value = d.camera_sn || "";
        document.getElementById("dMarkerColor").value = d.marker_color || "#2563eb";
        document.getElementById("dDescription").value = d.description || "";
        document.getElementById("btnDeviceSubmit").textContent = "保存设备修改";
        document.getElementById("btnDeviceCancelEdit").classList.remove("hidden");
      });
    });

    tbody.querySelectorAll("[data-ddel]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const d = state.devices.find((x) => Number(x.id) === Number(btn.dataset.ddel));
        if (!d) return;
        if (!confirm(`确认删除设备「${d.model_name}」？`)) return;
        try {
          await apiFetch(`/api/devices/${d.id}`, { method: "DELETE" });
          await loadInitialData(true);
          renderManageDevices();
          setManageFeedback(`已删除设备「${d.model_name}」`, true);
        } catch (err) {
          setManageFeedback(err.message, false);
        }
      });
    });
  }

  function resetUserForm() {
    document.getElementById("userForm").reset();
    document.getElementById("uEditId").value = "";
    document.getElementById("uUsername").disabled = false;
    document.getElementById("uActive").checked = true;
    document.getElementById("btnUserSubmit").textContent = "＋ 创建用户";
    document.getElementById("btnUserCancelEdit").classList.add("hidden");
  }

  async function loadAndRenderManageUsers() {
    try {
      manageUsersCache = await apiFetch("/api/users");
      const tbody = document.getElementById("manageUsersList");
      tbody.innerHTML = manageUsersCache
        .map(
          (u) => `
          <tr>
            <td><strong>${escapeHtml(u.username)}</strong></td>
            <td>${escapeHtml(u.real_name || "-")}</td>
            <td>${u.role === "admin" ? "管理员" : "普通用户"}</td>
            <td><span class="status-pill ${u.is_active ? "on" : "off"}">${u.is_active ? "启用" : "停用"}</span></td>
            <td>${escapeHtml(u.created_at || "-")}</td>
            <td style="white-space:nowrap;">
              <button type="button" class="btn btn-outline btn-xs" data-uedit="${u.id}">编辑</button>
              <button type="button" class="btn btn-danger btn-xs" data-udel="${u.id}">删除</button>
            </td>
          </tr>`
        )
        .join("");

      tbody.querySelectorAll("[data-uedit]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const u = manageUsersCache.find((x) => Number(x.id) === Number(btn.dataset.uedit));
          if (!u) return;
          document.getElementById("uEditId").value = String(u.id);
          document.getElementById("uUsername").value = u.username;
          document.getElementById("uUsername").disabled = true;
          document.getElementById("uRealName").value = u.real_name || "";
          document.getElementById("uRole").value = u.role || "user";
          document.getElementById("uPassword").value = "";
          document.getElementById("uActive").checked = Boolean(u.is_active);
          document.getElementById("btnUserSubmit").textContent = "保存用户修改";
          document.getElementById("btnUserCancelEdit").classList.remove("hidden");
        });
      });

      tbody.querySelectorAll("[data-udel]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const u = manageUsersCache.find((x) => Number(x.id) === Number(btn.dataset.udel));
          if (!u) return;
          if (!confirm(`确认删除账号「${u.username}」？`)) return;
          try {
            await apiFetch(`/api/users/${u.id}`, { method: "DELETE" });
            resetUserForm();
            await loadAndRenderManageUsers();
            setManageFeedback(`已删除用户「${u.username}」`, true);
          } catch (err) {
            setManageFeedback(err.message, false);
          }
        });
      });
    } catch (err) {
      setManageFeedback(err.message, false);
    }
  }

  function openManageModal(tab = "missions") {
    document.getElementById("missionEditForm").classList.add("hidden");
    resetDeviceForm();
    resetUserForm();
    switchManageTab(tab);
    bringModalToFront(document.getElementById("manageModal"));
  }

  document.getElementById("btnOpenManage").addEventListener("click", () => openManageModal("missions"));
  document.getElementById("btnManageProjects").addEventListener("click", () => openManageModal("missions"));
  document.getElementById("btnCloseManage").addEventListener("click", () =>
    document.getElementById("manageModal").classList.add("hidden")
  );
  document.getElementById("tabManageMissions").addEventListener("click", () => switchManageTab("missions"));
  document.getElementById("tabManageDevices").addEventListener("click", () => switchManageTab("devices"));
  document.getElementById("tabManageUsers").addEventListener("click", () => switchManageTab("users"));

  document.getElementById("btnCancelMissionEdit").addEventListener("click", () =>
    document.getElementById("missionEditForm").classList.add("hidden")
  );
  document.getElementById("missionEditForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = Number(document.getElementById("mEditId").value);
    try {
      const updated = await apiFetch(`/api/missions/${id}`, {
        method: "PUT",
        jsonBody: {
          mission_name: document.getElementById("mEditName").value.trim(),
          area_name: document.getElementById("mEditArea").value.trim(),
          device_id: Number(document.getElementById("mEditDeviceId").value),
          inspector: document.getElementById("mEditInspector").value.trim(),
          source_type: document.getElementById("mEditSourceType").value,
        },
      });
      document.getElementById("missionEditForm").classList.add("hidden");
      await loadInitialData(true);
      renderManageMissions();
      setManageFeedback(`已更新项目「${updated.mission_name}」`, true);
    } catch (err) {
      setManageFeedback(err.message, false);
    }
  });

  document.getElementById("btnDeviceCancelEdit").addEventListener("click", resetDeviceForm);
  document.getElementById("deviceForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = document.getElementById("dEditId").value;
    const payload = {
      model_name: document.getElementById("dModelName").value.trim(),
      serial_number: document.getElementById("dSerialNumber").value.trim(),
      camera_sn: document.getElementById("dCameraSn").value.trim(),
      marker_color: document.getElementById("dMarkerColor").value,
      description: document.getElementById("dDescription").value.trim(),
    };
    try {
      if (editId) {
        await apiFetch(`/api/devices/${editId}`, { method: "PUT", jsonBody: payload });
        setManageFeedback(`已更新设备「${payload.model_name}」`, true);
      } else {
        await apiFetch("/api/devices", { method: "POST", jsonBody: payload });
        setManageFeedback(`已新增设备「${payload.model_name}」`, true);
      }
      resetDeviceForm();
      await loadInitialData(true);
      renderManageDevices();
    } catch (err) {
      setManageFeedback(err.message, false);
    }
  });

  document.getElementById("btnUserCancelEdit").addEventListener("click", resetUserForm);
  document.getElementById("userForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = document.getElementById("uEditId").value;
    const payload = {
      username: document.getElementById("uUsername").value.trim(),
      real_name: document.getElementById("uRealName").value.trim(),
      role: document.getElementById("uRole").value,
      password: document.getElementById("uPassword").value,
      is_active: document.getElementById("uActive").checked,
    };
    try {
      if (editId) {
        await apiFetch(`/api/users/${editId}`, { method: "PUT", jsonBody: payload });
        setManageFeedback(`已更新用户「${payload.username}」`, true);
      } else {
        await apiFetch("/api/users", { method: "POST", jsonBody: payload });
        setManageFeedback(`已创建用户「${payload.username}」`, true);
      }
      resetUserForm();
      await loadAndRenderManageUsers();
    } catch (err) {
      setManageFeedback(err.message, false);
    }
  });

  // ============================================================================
  // 巡检报告中心（单点台账复核 + 批量检测 + 项目/范围综合报告 + Word/PDF导出）
  // ============================================================================
  let rcReportsCache = [];
  let rcSelectedReport = null;
  let rcMdEditMode = false;
  let rcMissionData = null;
  let rcBatchCancelRequested = false;
  let rcBatchRunning = false;

  function populateReportCenterMissionSelects() {
    const fSel = document.getElementById("rcMissionFilter");
    const sSel = document.getElementById("rcScopeSelect");
    const prevF = fSel?.value || "all";
    const prevS = sSel?.value || "__current__";
    if (fSel) {
      fSel.innerHTML = '<option value="all">全部项目</option>';
      (state.missions || []).forEach((m) => {
        fSel.insertAdjacentHTML("beforeend", `<option value="${m.id}">${escapeHtml(m.mission_name)} (${m.record_count})</option>`);
      });
      if ([...fSel.options].some((o) => o.value === prevF)) fSel.value = prevF;
    }
    if (sSel) {
      sSel.innerHTML = '<option value="__current__">当前地图筛选范围</option>';
      (state.missions || []).forEach((m) => {
        sSel.insertAdjacentHTML("beforeend", `<option value="${m.id}">${escapeHtml(m.mission_name)} (${m.record_count})</option>`);
      });
      if ([...sSel.options].some((o) => o.value === prevS)) sSel.value = prevS;
    }
  }

  function switchReportCenterTab(tab) {
    const isList = tab === "list";
    document.getElementById("tabRcList").classList.toggle("active", isList);
    document.getElementById("tabRcMission").classList.toggle("active", !isList);
    document.getElementById("paneRcList").classList.toggle("hidden", !isList);
    document.getElementById("paneRcMission").classList.toggle("hidden", isList);
    if (!isList && !rcMissionData) {
      loadMissionReportPreview();
    }
  }

  function renderRcSelectedReport(rep) {
    rcSelectedReport = rep || null;
    rcMdEditMode = false;
    const emptyEl = document.getElementById("rcDetailEmpty");
    const bodyEl = document.getElementById("rcDetailBody");
    if (!rep) {
      emptyEl.classList.remove("hidden");
      bodyEl.classList.add("hidden");
      return;
    }
    emptyEl.classList.add("hidden");
    bodyEl.classList.remove("hidden");

    document.getElementById("rcDetCode").textContent = `${rep.record_code} · ${rep.analysis_type_cn || "巡检报告"}`;
    document.getElementById("rcDetMeta").textContent =
      `${rep.mission_name || "独立数据"} · ${rep.area_name || "湘潭市"} · ${rep.capture_time || "-"} · 航高 ${rep.relative_altitude ?? "-"}m`;
    document.getElementById("linkRcSingleDocx").href = `/api/ai/reports/${rep.id}/docx`;
    const isAdmin = state.user?.role === "admin";
    document.getElementById("btnRcDeleteSingle").classList.toggle("hidden", !isAdmin);

    // 原图与检测标注图双图预览
    const pairEl = document.getElementById("rcImgPair");
    const rawUrl = rep.data_type !== "video" && rep.media_path ? encodeMediaRelPath(rep.media_path) : null;
    const detUrl = rep.detected_image_path ? encodeMediaRelPath(rep.detected_image_path) : null;
    if (rawUrl || detUrl) {
      pairEl.classList.remove("hidden");
      const rawCard = document.getElementById("rcRawLink");
      const detCard = document.getElementById("rcDetLink");
      if (rawUrl) {
        rawCard.classList.remove("hidden");
        rawCard.href = rawUrl;
        document.getElementById("rcRawImg").src = `${rawUrl}?thumb=1`;
      } else {
        rawCard.classList.add("hidden");
      }
      if (detUrl) {
        detCard.classList.remove("hidden");
        detCard.href = detUrl;
        document.getElementById("rcDetImg").src = `${detUrl}?thumb=1`;
      } else {
        detCard.classList.add("hidden");
      }
    } else {
      pairEl.classList.add("hidden");
    }

    // 目标数量标签
    const chipsEl = document.getElementById("rcDetChips");
    let parsed = null;
    try {
      parsed = rep.detected_objects_json ? JSON.parse(rep.detected_objects_json) : null;
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.counts_cn) {
      const pills = [`<span class="detect-chip total">检出目标 ${Number(parsed.total || 0)}</span>`];
      if (parsed.avg_conf) pills.push(`<span class="detect-chip">置信度 ${Number(parsed.avg_conf).toFixed(2)}</span>`);
      Object.entries(parsed.counts_cn).forEach(([k, v]) => {
        const cls = k === "行人" || k === "人群" ? "people" : "vehicle";
        pills.push(`<span class="detect-chip ${cls}">${escapeHtml(k)} ${Number(v)}</span>`);
      });
      chipsEl.innerHTML = pills.join("");
      chipsEl.classList.remove("hidden");
    } else {
      chipsEl.classList.add("hidden");
      chipsEl.innerHTML = "";
    }

    // 复核表单与正文
    document.getElementById("rcEditStatus").value = rep.review_status || "待复核";
    document.getElementById("rcEditReviewer").value = rep.reviewer || state.user?.real_name || "";
    document.getElementById("rcEditNote").value = rep.review_note || "";
    document.getElementById("rcEditMarkdown").value = rep.report_markdown || "";
    document.getElementById("rcMdPreview").innerHTML = renderSimpleMarkdown(rep.report_markdown || "");
    document.getElementById("rcMdPreview").classList.remove("hidden");
    document.getElementById("rcEditMarkdown").classList.add("hidden");
    document.getElementById("btnRcToggleMdEdit").textContent = "编辑正文";

    document.querySelectorAll("#rcReportTableBody tr").forEach((tr) => {
      tr.classList.toggle("active", Number(tr.dataset.rid) === Number(rep.id));
    });
  }

  async function loadReportCenterList(selectReportId = null) {
    const params = new URLSearchParams();
    const mid = document.getElementById("rcMissionFilter").value;
    const atype = document.getElementById("rcTypeFilter").value;
    const rstatus = document.getElementById("rcStatusFilter").value;
    const kw = document.getElementById("rcKeyword").value.trim();
    if (mid && mid !== "all") params.set("mission_id", mid);
    if (atype && atype !== "all") params.set("analysis_type", atype);
    if (rstatus && rstatus !== "all") params.set("review_status", rstatus);
    if (kw) params.set("keyword", kw);

    const tbody = document.getElementById("rcReportTableBody");
    tbody.innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;">正在加载报告台账...</td></tr>';
    try {
      const res = await apiFetch("/api/reports?" + params.toString());
      rcReportsCache = res.items || [];
      const sc = res.status_counts || {};
      document.getElementById("rcStatusSummary").innerHTML =
        `<span>共 <b>${res.total || 0}</b> 份</span>` +
        `<span class="review-pill pending">待复核 ${sc["待复核"] || 0}</span>` +
        `<span class="review-pill normal">正常 ${sc["正常"] || 0}</span>` +
        `<span class="review-pill abnormal">异常 ${sc["异常待处置"] || 0}</span>` +
        `<span class="review-pill archived">已归档 ${sc["已复核归档"] || 0}</span>`;

      if (!rcReportsCache.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center;padding:24px;">暂无符合条件的巡检报告</td></tr>';
        renderRcSelectedReport(null);
        return;
      }

      tbody.innerHTML = rcReportsCache
        .map((r) => {
          const st = r.review_status || "待复核";
          return `
            <tr data-rid="${r.id}">
              <td><strong>${escapeHtml(r.record_code)}</strong><div class="muted">${escapeHtml(r.mission_name || r.area_name || "独立数据")}</div></td>
              <td>${escapeHtml(r.analysis_type_cn || "巡检报告")}<div class="muted">目标 ${Number(r.detected_total || 0)} 个</div></td>
              <td><span class="review-pill ${reviewStatusClass(st)}">${escapeHtml(st)}</span></td>
              <td class="muted">${escapeHtml((r.created_at || "").slice(5, 16))}</td>
              <td><button type="button" class="btn btn-outline btn-xs" data-rc-fly="${escapeHtml(r.record_code)}">定位</button></td>
            </tr>`;
        })
        .join("");

      tbody.querySelectorAll("tr[data-rid]").forEach((tr) => {
        tr.addEventListener("click", (e) => {
          if (e.target.closest("[data-rc-fly]")) return;
          const r = rcReportsCache.find((x) => Number(x.id) === Number(tr.dataset.rid));
          if (r) renderRcSelectedReport(r);
        });
      });
      tbody.querySelectorAll("[data-rc-fly]").forEach((btn) => {
        btn.addEventListener("click", () => {
          document.getElementById("reportCenterModal").classList.add("hidden");
          selectRecord(btn.dataset.rcFly, true);
        });
      });

      const targetId = selectReportId || rcSelectedReport?.id || rcReportsCache[0].id;
      const found = rcReportsCache.find((x) => Number(x.id) === Number(targetId)) || rcReportsCache[0];
      renderRcSelectedReport(found);
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="error-box">${escapeHtml(err.message)}</td></tr>`;
    }
  }

  function buildRcMissionScopeFilters() {
    const val = document.getElementById("rcScopeSelect").value;
    if (val === "__current__") return buildSearchFilters();
    return { mission_id: Number(val) };
  }

  async function loadMissionReportPreview() {
    const emptyEl = document.getElementById("rcMissionEmpty");
    const resEl = document.getElementById("rcMissionResult");
    emptyEl.textContent = "正在汇总项目航线、影像构成与目标识别统计...";
    emptyEl.classList.remove("hidden");
    resEl.classList.add("hidden");
    try {
      const data = await apiFetch("/api/reports/mission/preview", {
        method: "POST",
        jsonBody: { filters: buildRcMissionScopeFilters() },
      });
      rcMissionData = data;
      const s = data.summary || {};
      const ds = data.detection_summary || {};
      document.getElementById("rcMissionTitle").value = data.scope_title || "";
      document.getElementById("rcMissionReviewer").value = state.user?.real_name || "";
      document.getElementById("rcMissionReviewNote").value = "";
      document.getElementById("rcMissionMarkdown").value = data.report_markdown || "";

      document.getElementById("rcMissionKpis").innerHTML = `
        <div class="kpi-card"><div class="kpi-val">${s.total || 0}</div><div class="kpi-lbl">影像总数</div></div>
        <div class="kpi-card"><div class="kpi-val kpi-green">${s.track_length_km || 0} km</div><div class="kpi-lbl">估算航程</div></div>
        <div class="kpi-card"><div class="kpi-val kpi-blue">${ds.analyzed_records || 0} / ${ds.total_targets || 0}</div><div class="kpi-lbl">已检影像 / 检出目标</div></div>
        <div class="kpi-card"><div class="kpi-val kpi-amber">${s.rtk_fixed_pct || 0}%</div><div class="kpi-lbl">RTK 固定解比例</div></div>
      `;

      const totalCnt = Math.max(1, Number(s.total || 0));
      document.getElementById("rcMissionTypeTable").innerHTML =
        `<table class="manage-table"><thead><tr><th>数据类型</th><th>数量</th><th>占比</th></tr></thead><tbody>` +
        (data.by_type || [])
          .map((t) => `<tr><td>${escapeHtml(t.label)}</td><td>${t.count}</td><td>${((t.count / totalCnt) * 100).toFixed(1)}%</td></tr>`)
          .join("") +
        `</tbody></table>`;

      const detRows = ds.counts_rows || [];
      document.getElementById("rcMissionDetTable").innerHTML = detRows.length
        ? `<table class="manage-table"><thead><tr><th>地物类别</th><th>累计检出</th><th>占比</th></tr></thead><tbody>` +
          detRows.map((c) => `<tr><td>${escapeHtml(c.label)}</td><td>${c.count}</td><td>${c.pct}%</td></tr>`).join("") +
          `</tbody></table>`
        : `<div class="muted" style="padding:12px;">当前范围尚无目标检测统计（有 ${ds.unanalyzed_photos || 0} 张照片未检测，可点击上方“批量检测未检照片”）。</div>`;

      const hpEl = document.getElementById("rcMissionHotspots");
      hpEl.innerHTML = (data.hotspots || [])
        .map((hp) => {
          const imgPath = hp.detected_image_path || (hp.data_type !== "video" ? hp.media_path : null);
          const imgHtml = imgPath ? `<img src="${encodeMediaRelPath(imgPath)}?thumb=1" alt="${escapeHtml(hp.record_code)}" />` : "";
          const clsTxt = Object.entries(hp.counts_cn || {}).slice(0, 3).map(([k, v]) => `${k}:${v}`).join(" / ") || "暂无检测统计";
          return `
            <div class="rc-hotspot-card">
              <div class="rc-hotspot-head">
                <strong>${escapeHtml(hp.record_code)}</strong>
                <span class="review-pill ${reviewStatusClass(hp.review_status)}">${escapeHtml(hp.review_status || "未检测")}</span>
              </div>
              ${imgHtml}
              <div class="muted">航高 ${hp.relative_altitude}m · 目标 ${hp.detected_total || 0} (${escapeHtml(clsTxt)})</div>
              <button type="button" class="btn btn-outline btn-xs" data-hp-fly="${escapeHtml(hp.record_code)}">定位到地图</button>
            </div>`;
        })
        .join("");
      hpEl.querySelectorAll("[data-hp-fly]").forEach((btn) => {
        btn.addEventListener("click", () => {
          document.getElementById("reportCenterModal").classList.add("hidden");
          selectRecord(btn.dataset.hpFly, true);
        });
      });

      const batchBtn = document.getElementById("btnBatchAnalyzeMission");
      batchBtn.textContent = ds.unanalyzed_photos
        ? `批量检测未检照片 (${ds.unanalyzed_photos} 张)`
        : "范围内照片已全部检测";
      batchBtn.disabled = !ds.unanalyzed_photos || rcBatchRunning;

      emptyEl.classList.add("hidden");
      resEl.classList.remove("hidden");
    } catch (err) {
      emptyEl.textContent = `综合报告汇总失败：${err.message}`;
    }
  }

  function openPrintableHtmlWindow(title, bodyHtml) {
    const win = window.open("", "_blank", "width=960,height=800");
    if (!win) {
      showToast("浏览器拦截了打印窗口，请允许弹出窗口后重试", "warn");
      return;
    }
    win.document.write(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${escapeHtml(title)}</title>
      <style>
        body { font-family: "Microsoft YaHei", SimSun, sans-serif; color: #0f172a; margin: 28px 36px; line-height: 1.65; }
        h1 { text-align: center; font-size: 20px; margin-bottom: 6px; }
        .sub { text-align: center; color: #475569; font-size: 12px; margin-bottom: 18px; }
        h2, h3 { border-bottom: 1px solid #cbd5e1; padding-bottom: 4px; margin-top: 18px; font-size: 15px; }
        table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 12px; }
        th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
        th { background: #f1f5f9; }
        .img-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 10px 0; }
        .img-pair figure { margin: 0; text-align: center; }
        .img-pair img { max-width: 100%; max-height: 260px; border: 1px solid #cbd5e1; }
        figcaption { font-size: 11px; color: #475569; margin-top: 4px; }
        @media print { .no-print { display: none; } }
      </style></head><body>
      <div class="no-print" style="text-align:right;margin-bottom:12px;">
        <button onclick="window.print()" style="padding:6px 14px;background:#2563eb;color:#fff;border:none;border-radius:5px;cursor:pointer;">打印 / 另存为 PDF</button>
      </div>
      ${bodyHtml}
      </body></html>`);
    win.document.close();
  }

  async function openReportCenter(initialTab = "list", focusReportId = null) {
    populateReportCenterMissionSelects();
    switchReportCenterTab(initialTab);
    bringModalToFront(document.getElementById("reportCenterModal"));
    if (initialTab === "list") {
      await loadReportCenterList(focusReportId);
    } else {
      await loadMissionReportPreview();
    }
  }

  document.getElementById("btnOpenReports")?.addEventListener("click", () => openReportCenter("list"));
  document.getElementById("btnOpenReportFromDetail")?.addEventListener("click", () => openReportCenter("list", currentAiReportId));
  document.getElementById("btnCloseReportCenter")?.addEventListener("click", () =>
    document.getElementById("reportCenterModal").classList.add("hidden")
  );
  document.getElementById("tabRcList")?.addEventListener("click", () => {
    switchReportCenterTab("list");
    loadReportCenterList();
  });
  document.getElementById("tabRcMission")?.addEventListener("click", () => {
    switchReportCenterTab("mission");
    loadMissionReportPreview();
  });
  document.getElementById("btnRcRefresh")?.addEventListener("click", () => loadReportCenterList());
  ["rcMissionFilter", "rcTypeFilter", "rcStatusFilter"].forEach((id) => {
    document.getElementById(id)?.addEventListener("change", () => loadReportCenterList());
  });
  document.getElementById("rcKeyword")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadReportCenterList();
  });

  document.getElementById("btnRcLocate")?.addEventListener("click", () => {
    if (!rcSelectedReport) return;
    document.getElementById("reportCenterModal").classList.add("hidden");
    selectRecord(rcSelectedReport.record_code, true);
  });

  document.getElementById("btnRcToggleMdEdit")?.addEventListener("click", () => {
    rcMdEditMode = !rcMdEditMode;
    document.getElementById("rcMdPreview").classList.toggle("hidden", rcMdEditMode);
    document.getElementById("rcEditMarkdown").classList.toggle("hidden", !rcMdEditMode);
    document.getElementById("btnRcToggleMdEdit").textContent = rcMdEditMode ? "预览正文" : "编辑正文";
    if (!rcMdEditMode) {
      document.getElementById("rcMdPreview").innerHTML = renderSimpleMarkdown(document.getElementById("rcEditMarkdown").value);
    }
  });

  document.getElementById("rcReviewForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!rcSelectedReport) return;
    const btn = document.getElementById("btnRcSaveReview");
    btn.disabled = true;
    try {
      const updated = await apiFetch(`/api/ai/reports/${rcSelectedReport.id}`, {
        method: "PUT",
        jsonBody: {
          review_status: document.getElementById("rcEditStatus").value,
          reviewer: document.getElementById("rcEditReviewer").value.trim(),
          review_note: document.getElementById("rcEditNote").value.trim(),
          report_markdown: document.getElementById("rcEditMarkdown").value.trim(),
        },
      });
      showToast("报告复核与修改已保存至数据库", "ok");
      await loadReportCenterList(updated.id);
      if (state.selectedCode === updated.record_code) {
        await selectRecord(updated.record_code, false);
      }
    } catch (err) {
      showToast("保存复核失败：" + err.message, "err");
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("btnRcDeleteSingle")?.addEventListener("click", async () => {
    if (!rcSelectedReport || state.user?.role !== "admin") return;
    if (!confirm(`确认删除点位 ${rcSelectedReport.record_code} 的这条巡检报告？`)) return;
    try {
      const delCode = rcSelectedReport.record_code;
      await apiFetch(`/api/ai/reports/${rcSelectedReport.id}`, { method: "DELETE" });
      showToast("报告已删除", "ok");
      rcSelectedReport = null;
      await loadReportCenterList();
      if (state.selectedCode === delCode) await selectRecord(delCode, false);
    } catch (err) {
      showToast("删除失败：" + err.message, "err");
    }
  });

  document.getElementById("btnRcPrintSingle")?.addEventListener("click", () => {
    if (!rcSelectedReport) return;
    const r = rcSelectedReport;
    const rawUrl = r.data_type !== "video" && r.media_path ? encodeMediaRelPath(r.media_path) : null;
    const detUrl = r.detected_image_path ? encodeMediaRelPath(r.detected_image_path) : null;
    const imgHtml =
      rawUrl || detUrl
        ? `<div class="img-pair">${rawUrl ? `<figure><img src="${rawUrl}"/><figcaption>原始航拍影像</figcaption></figure>` : ""}${detUrl ? `<figure><img src="${detUrl}"/><figcaption>目标检测标注图</figcaption></figure>` : ""}</div>`
        : "";
    openPrintableHtmlWindow(
      `巡检报告_${r.record_code}`,
      `<h1>无人机巡检单点分析报告（${escapeHtml(r.analysis_type_cn || "巡检报告")}）</h1>
       <div class="sub">记录编码：${escapeHtml(r.record_code)} ｜ 项目：${escapeHtml(r.mission_name || "独立数据")} ｜ 复核状态：${escapeHtml(r.review_status || "待复核")} ｜ 生成时间：${escapeHtml(r.created_at || "-")}</div>
       <table><tr><th>巡检区域</th><td>${escapeHtml(r.area_name || "湘潭市")}</td><th>采集设备</th><td>${escapeHtml(r.device_model || "-")}</td></tr>
       <tr><th>WGS84坐标</th><td>${Number(r.longitude || 0).toFixed(6)}, ${Number(r.latitude || 0).toFixed(6)}</td><th>相对航高</th><td>${escapeHtml(r.relative_altitude ?? "-")} m</td></tr>
       <tr><th>复核人</th><td>${escapeHtml(r.reviewer || "待填写")}</td><th>复核意见</th><td>${escapeHtml(r.review_note || "无")}</td></tr></table>
       ${imgHtml}
       ${renderSimpleMarkdown(document.getElementById("rcEditMarkdown").value || r.report_markdown || "")}`
    );
  });

  document.getElementById("btnBuildMissionReport")?.addEventListener("click", loadMissionReportPreview);
  document.getElementById("rcScopeSelect")?.addEventListener("change", loadMissionReportPreview);

  document.getElementById("btnStopBatchAnalyze")?.addEventListener("click", () => {
    rcBatchCancelRequested = true;
    showToast("正在停止批量检测，请稍候当前照片完成...", "warn");
  });

  document.getElementById("btnBatchAnalyzeMission")?.addEventListener("click", async () => {
    if (rcBatchRunning || !rcMissionData) return;
    const codes = rcMissionData.detection_summary?.unanalyzed_codes || [];
    if (!codes.length) return;
    if (!confirm(`将对当前范围内未检测的 ${codes.length} 张航拍照片顺序执行 YOLO 目标检测并生成报告，确认开始？`)) return;

    rcBatchRunning = true;
    rcBatchCancelRequested = false;
    const box = document.getElementById("rcBatchProgressBox");
    const txt = document.getElementById("rcBatchProgressText");
    const fill = document.getElementById("rcBatchProgressFill");
    const batchBtn = document.getElementById("btnBatchAnalyzeMission");
    const taskType = document.getElementById("rcBatchTaskType").value || "report";
    const batchModelId = document.getElementById("rcBatchModelId")?.value || "visdrone";
    batchBtn.disabled = true;
    box.classList.remove("hidden");
    let okCnt = 0;
    let errCnt = 0;
    try {
      for (let i = 0; i < codes.length; i++) {
        if (rcBatchCancelRequested) break;
        const pct = Math.round((i / codes.length) * 100);
        txt.textContent = `正在检测 ${i + 1} / ${codes.length}（${codes[i]}，成功 ${okCnt} / 失败 ${errCnt}）...`;
        fill.style.width = `${pct}%`;
        try {
          await apiFetch("/api/ai/analyze", {
            method: "POST",
            jsonBody: { record_code: codes[i], analysis_type: taskType, model_id: batchModelId },
          });
          okCnt += 1;
        } catch {
          errCnt += 1;
        }
      }
      fill.style.width = "100%";
      showToast(
        rcBatchCancelRequested
          ? `批量检测已停止：已完成 ${okCnt} 张，失败 ${errCnt} 张`
          : `批量检测完成：成功 ${okCnt} 张，失败 ${errCnt} 张`,
        errCnt ? "warn" : "ok"
      );
      await loadMissionReportPreview();
    } finally {
      rcBatchRunning = false;
      box.classList.add("hidden");
      batchBtn.disabled = false;
    }
  });

  document.getElementById("btnExportMissionDocx")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (!rcMissionData || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "正在生成 Word...";
    try {
      const resp = await fetch("/api/reports/mission/docx", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
        },
        body: JSON.stringify({
          filters: buildRcMissionScopeFilters(),
          title: document.getElementById("rcMissionTitle").value.trim(),
          report_markdown: document.getElementById("rcMissionMarkdown").value,
          reviewer: document.getElementById("rcMissionReviewer").value.trim(),
          review_note: document.getElementById("rcMissionReviewNote").value.trim(),
        }),
      });
      if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).message || `HTTP ${resp.status}`);
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const titleSafe = (document.getElementById("rcMissionTitle").value.trim() || "无人机巡检综合报告").replace(/[\\/:*?"<>|]/g, "_");
      a.download = `${titleSafe}.docx`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      showToast("已导出项目综合 Word 报告", "ok");
    } catch (err) {
      showToast("导出综合 Word 失败：" + err.message, "err");
    } finally {
      btn.disabled = false;
      btn.textContent = "导出综合 Word 报告";
    }
  });

  document.getElementById("btnPrintMissionReport")?.addEventListener("click", () => {
    if (!rcMissionData) return;
    const d = rcMissionData;
    const s = d.summary || {};
    const title = document.getElementById("rcMissionTitle").value.trim() || d.scope_title;
    const reviewer = document.getElementById("rcMissionReviewer").value.trim() || "待填写";
    const note = document.getElementById("rcMissionReviewNote").value.trim() || "无";
    const hpHtml = (d.hotspots || [])
      .map((hp, i) => {
        const rawUrl = hp.data_type !== "video" && hp.media_path ? encodeMediaRelPath(hp.media_path) : null;
        const detUrl = hp.detected_image_path ? encodeMediaRelPath(hp.detected_image_path) : null;
        return `<h3>${i + 1}. ${escapeHtml(hp.record_code)}（${escapeHtml(hp.review_status || "未检测")} · 目标 ${hp.detected_total || 0}）</h3>
          <div style="font-size:12px;color:#475569;">时间：${escapeHtml(hp.capture_time)} ｜ 坐标：${Number(hp.longitude).toFixed(6)}, ${Number(hp.latitude).toFixed(6)} ｜ 航高：${hp.relative_altitude}m</div>
          <div class="img-pair">${rawUrl ? `<figure><img src="${rawUrl}"/><figcaption>原图</figcaption></figure>` : ""}${detUrl ? `<figure><img src="${detUrl}"/><figcaption>检测标注图</figcaption></figure>` : ""}</div>`;
      })
      .join("");
    openPrintableHtmlWindow(
      title,
      `<h1>${escapeHtml(title)}</h1>
       <div class="sub">报告编号：${escapeHtml(d.report_no)} ｜ 生成时间：${escapeHtml(d.generated_at)} ｜ 复核签发人：${escapeHtml(reviewer)}</div>
       <h2>一、任务与统计概况</h2>
       <table><tr><th>巡检区域</th><td>${escapeHtml((d.area_names || []).join("、"))}</td><th>影像总数</th><td>${s.total || 0} 条</td></tr>
       <tr><th>估算航程</th><td>${s.track_length_km || 0} km</td><th>航高区间</th><td>${s.min_altitude || 0} ~ ${s.max_altitude || 0} m（均值 ${s.avg_altitude || 0} m）</td></tr>
       <tr><th>RTK固定解比例</th><td>${s.rtk_fixed_pct || 0}%</td><th>综合处置意见</th><td>${escapeHtml(note)}</td></tr></table>
       <h2>二、综合结论与建议</h2>
       ${renderSimpleMarkdown(document.getElementById("rcMissionMarkdown").value)}
       <h2>三、重点点位影像对照</h2>
       ${hpHtml}`
    );
  });

  // 原图 / 检测结果图切换
  document.getElementById("btnShowRawImg")?.addEventListener("click", () => setPreviewImageMode("raw"));
  document.getElementById("btnShowDetImg")?.addEventListener("click", () => setPreviewImageMode("detected"));

  // 单点目标检测与巡检报告生成（记录当前推理编码，切换点位不串态）
  document.getElementById("btnRunAi").addEventListener("click", async () => {
    const code = state.selectedDetail?.record_code;
    if (!code || code !== state.selectedCode || analyzingRecordCode) return;
    if (state.selectedDetail.data_type === "video") {
      await startVideoJobFromRecord(code);
      return;
    }
    analyzingRecordCode = code;
    syncRunAiButtonState();
    try {
      await apiFetch("/api/ai/analyze", {
        method: "POST",
        jsonBody: {
          record_code: code,
          analysis_type: document.getElementById("aiTaskType").value,
          model_id: document.getElementById("aiModelSelect")?.value || "visdrone",
        },
      });
      if (state.selectedCode === code) {
        autoShowDetectedOnce = true;
        await selectRecord(code, false);
      }
      showToast(`已完成 ${code} 目标检测并存档`, "ok");
    } catch (err) {
      if (state.selectedCode === code) document.getElementById("aiReportOutput").textContent = `分析失败: ${err.message}`;
      showToast("目标检测失败：" + err.message, "err");
    } finally {
      analyzingRecordCode = null;
      syncRunAiButtonState();
    }
  });

  // ============================================================================
  // 无人机视频目标检测
  // ============================================================================
  let vvPollTimer = null;
  let vvPollingJobId = null;
  let vvActiveJobId = null;
  let vvAnyRunning = false;

  function stopVvPolling() {
    if (vvPollTimer) {
      clearInterval(vvPollTimer);
      vvPollTimer = null;
    }
    vvPollingJobId = null;
  }

  function showVvError(msg) {
    const el = document.getElementById("vvError");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
    } else {
      el.textContent = msg;
      el.classList.remove("hidden");
    }
  }

  async function refreshVisionStatusBanner() {
    const banner = document.getElementById("vvStatusBanner");
    try {
      const st = await apiFetch("/api/vision/status");
      if (st.available) {
        const devTxt = st.device && st.device !== "cpu" ? `GPU (${st.device})` : "CPU";
        banner.className = "meta-detect-box ok";
        banner.textContent = `目标检测模型已就绪（YOLOv8 VisDrone 11 类地物识别，权重 ${st.weights_name}，设备 ${devTxt}）`;
      } else {
        banner.className = "meta-detect-box warn";
        banner.textContent = "未检测到目标检测模型权重或推理环境，请检查服务部署配置。";
      }
    } catch (err) {
      banner.className = "meta-detect-box warn";
      banner.textContent = `检测引擎状态查询失败：${err.message}`;
    }
  }

  async function refreshVvJobsBar() {
    const bar = document.getElementById("vvJobsBar");
    try {
      const jobs = await apiFetch("/api/vision/video/jobs");
      vvAnyRunning = Boolean((jobs || []).some((j) => j.status === "running"));
      document.getElementById("btnStartVideoJob").disabled = vvAnyRunning;
      if (!jobs || !jobs.length) {
        bar.classList.add("hidden");
        bar.innerHTML = "";
        return;
      }
      bar.classList.remove("hidden");
      bar.innerHTML =
        '<span class="muted">本会话任务：</span>' +
        jobs
          .slice(0, 6)
          .map((j) => {
            const stTxt =
              j.status === "done" ? "已完成" : j.status === "cancelled" ? "已取消" : j.status === "failed" ? "失败" : "运行中";
            const active = j.job_id === vvActiveJobId ? "active" : "";
            return `<button type="button" class="vv-job-chip ${active}" data-jid="${escapeHtml(j.job_id)}">[${stTxt}] ${escapeHtml(j.filename)} (${j.imgsz}px)</button>`;
          })
          .join("");
      bar.querySelectorAll("[data-jid]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const j = await apiFetch(`/api/vision/video/jobs/${encodeURIComponent(btn.dataset.jid)}`);
          renderVvJob(j);
        });
      });
    } catch {
      // ignore
    }
  }

  function syncVvPlayButtonLabel() {
    const o = document.getElementById("vvOrigVideo");
    const d = document.getElementById("vvDetVideo");
    const btn = document.getElementById("btnVvSyncPlay");
    if (!btn) return;
    const playing = o && d && !o.paused && !d.paused && !o.ended && !d.ended;
    btn.textContent = playing ? "同步暂停" : "同步播放";
  }

  function renderVvJob(job, fromPoll = false) {
    if (!job) return;
    vvActiveJobId = job.job_id;
    const progBox = document.getElementById("vvProgressBox");
    const resBox = document.getElementById("vvResultBox");
    const submitBtn = document.getElementById("btnStartVideoJob");

    if (job.status === "running") {
      vvAnyRunning = true;
      showVvError("");
      resBox.classList.add("hidden");
      progBox.classList.remove("hidden");
      submitBtn.disabled = true;
      const framesHint = job.total_frames ? ` · 共 ${job.total_frames} 帧` : "";
      document.getElementById("vvProgressTitle").textContent =
        `正在检测「${job.filename}」（尺寸 ${job.imgsz} px${framesHint}，已耗时 ${job.elapsed_sec || 0} 秒）...`;
      if (vvPollingJobId !== job.job_id) {
        startVvPolling(job.job_id);
      }
      return;
    }

    if (vvPollingJobId === job.job_id) stopVvPolling();
    progBox.classList.add("hidden");

    if (job.status === "failed" || job.status === "cancelled") {
      resBox.classList.add("hidden");
      showVvError(job.status === "cancelled" ? "该视频检测任务已取消" : `视频检测失败：${job.error || "未知错误"}`);
      refreshVvJobsBar();
      return;
    }

    showVvError("");
    const st = job.stats || {};
    document.getElementById("vvStatFrames").textContent = String(st.frames ?? 0);
    document.getElementById("vvStatBoxes").textContent = String(st.boxes ?? 0);
    document.getElementById("vvStatInferFps").textContent = Number(st.inference_fps || 0).toFixed(2);
    document.getElementById("vvStatProcFps").textContent = Number(st.processing_fps || 0).toFixed(2);

    const origVid = document.getElementById("vvOrigVideo");
    const detVid = document.getElementById("vvDetVideo");
    if (origVid.getAttribute("src") !== job.original_url) origVid.src = job.original_url;
    if (detVid.getAttribute("src") !== job.detection_url) detVid.src = job.detection_url;
    syncVvPlayButtonLabel();

    const dlDet = document.getElementById("linkVvDownloadDet");
    dlDet.href = `${job.detection_url}?download=1`;
    const dlDocx = document.getElementById("linkVvDownloadDocx");
    if (job.report_url) {
      dlDocx.href = job.report_url;
      dlDocx.classList.remove("hidden");
    } else {
      dlDocx.classList.add("hidden");
    }
    document.getElementById("vvReviewOutput").textContent = job.review || "视频检测已完成。";
    resBox.classList.remove("hidden");
    refreshVvJobsBar();

    // 若为关联项目视频且刚刚轮询完成，刷新右侧历史报告列表以展示自动归档的视频检测报告
    if (fromPoll && job.record_code && state.selectedCode === job.record_code) {
      selectRecord(job.record_code, false);
      showToast("视频检测完成并已自动写入巡检报告", "ok");
    }
  }

  function startVvPolling(jobId) {
    stopVvPolling();
    vvPollingJobId = jobId;
    vvPollTimer = setInterval(async () => {
      try {
        const j = await apiFetch(`/api/vision/video/jobs/${encodeURIComponent(jobId)}`);
        if (vvActiveJobId === jobId) renderVvJob(j, true);
        else if (j.status !== "running") {
          stopVvPolling();
          refreshVvJobsBar();
        }
      } catch (err) {
        stopVvPolling();
        showVvError(`轮询视频检测进度失败：${err.message}`);
        refreshVvJobsBar();
      }
    }, 2000);
  }

  document.getElementById("btnCancelVideoJob")?.addEventListener("click", async () => {
    if (!vvActiveJobId) return;
    try {
      const j = await apiFetch(`/api/vision/video/jobs/${encodeURIComponent(vvActiveJobId)}/cancel`, { method: "POST" });
      renderVvJob(j);
      showToast("已取消当前视频检测任务", "warn");
    } catch (err) {
      showVvError(err.message);
    }
  });

  ["vvOrigVideo", "vvDetVideo"].forEach((id) => {
    const v = document.getElementById(id);
    if (!v) return;
    v.addEventListener("play", syncVvPlayButtonLabel);
    v.addEventListener("pause", syncVvPlayButtonLabel);
    v.addEventListener("ended", syncVvPlayButtonLabel);
  });

  async function startVideoJobFromRecord(recordCode) {
    bringModalToFront(document.getElementById("videoVisionModal"));
    await Promise.all([refreshVisionStatusBanner(), refreshVvJobsBar()]);
    showVvError("");
    const submitBtn = document.getElementById("btnStartVideoJob");
    submitBtn.disabled = true;
    try {
      const imgsz = Number(document.getElementById("vvImgsz").value || 640);
      const modelId = document.getElementById("vvModelId")?.value || "visdrone";
      const job = await apiFetch("/api/vision/video/jobs/from-record", {
        method: "POST",
        jsonBody: { record_code: recordCode, imgsz, model_id: modelId },
      });
      renderVvJob(job);
      refreshVvJobsBar();
      if (job.status === "running") startVvPolling(job.job_id);
    } catch (err) {
      submitBtn.disabled = false;
      showVvError(err.message);
    }
  }

  document.getElementById("btnDetectCurrentVideo")?.addEventListener("click", () => {
    const code = state.selectedDetail?.record_code;
    if (code) startVideoJobFromRecord(code);
  });

  const videoSrtInput = document.getElementById("videoSrtInput");
  document.getElementById("btnImportVideoSrt")?.addEventListener("click", () => {
    if (!state.selectedDetail || state.selectedDetail.data_type !== "video") return;
    videoSrtInput?.click();
  });
  videoSrtInput?.addEventListener("change", async () => {
    const code = state.selectedDetail?.record_code;
    const f = videoSrtInput.files?.[0];
    videoSrtInput.value = "";
    if (!code || !f) return;
    const fd = new FormData();
    fd.append("track_file", f);
    try {
      const res = await apiFetch("/api/inspections/" + encodeURIComponent(code) + "/track", {
        method: "POST",
        body: fd,
      });
      showToast(`已导入 ${res.point_count} 个视频轨迹点（里程 ${res.track_length_m} m）`, "ok");
      await selectRecord(code, false);
    } catch (err) {
      showToast("导入 .SRT 轨迹失败：" + err.message, "err");
    }
  });

  document.getElementById("btnOpenVideoVision")?.addEventListener("click", async () => {
    bringModalToFront(document.getElementById("videoVisionModal"));
    await Promise.all([refreshVisionStatusBanner(), refreshVvJobsBar()]);
  });
  document.getElementById("btnCloseVideoVision")?.addEventListener("click", () => {
    const o = document.getElementById("vvOrigVideo");
    const d = document.getElementById("vvDetVideo");
    o?.pause();
    d?.pause();
    document.getElementById("videoVisionModal").classList.add("hidden");
  });

  document.getElementById("videoVisionForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fileInput = document.getElementById("vvFile");
    const file = fileInput.files && fileInput.files[0];
    if (!file) {
      showVvError("请先选择一个无人机航拍视频文件（.mp4 / .avi / .mov / .mkv / .webm）");
      return;
    }
    showVvError("");
    const submitBtn = document.getElementById("btnStartVideoJob");
    submitBtn.disabled = true;
    try {
      const fd = new FormData();
      fd.append("video", file);
      fd.append("imgsz", document.getElementById("vvImgsz").value || "640");
      fd.append("model_id", document.getElementById("vvModelId")?.value || "visdrone");
      const job = await apiFetch("/api/vision/video/jobs", { method: "POST", body: fd });
      renderVvJob(job);
      refreshVvJobsBar();
      if (job.status === "running") startVvPolling(job.job_id);
    } catch (err) {
      submitBtn.disabled = false;
      showVvError(err.message);
    }
  });

  document.getElementById("btnVvSyncPlay")?.addEventListener("click", () => {
    const o = document.getElementById("vvOrigVideo");
    const d = document.getElementById("vvDetVideo");
    const btn = document.getElementById("btnVvSyncPlay");
    if (!o.src || !d.src) return;
    if (o.paused || d.paused) {
      const t = Math.min(o.currentTime || 0, d.currentTime || 0);
      o.currentTime = t;
      d.currentTime = t;
      o.play().catch(() => {});
      d.play().catch(() => {});
      btn.textContent = "同步暂停";
    } else {
      o.pause();
      d.pause();
      btn.textContent = "同步播放";
    }
  });

  document.getElementById("btnVvSyncReset")?.addEventListener("click", () => {
    const o = document.getElementById("vvOrigVideo");
    const d = document.getElementById("vvDetVideo");
    if (!o.src || !d.src) return;
    o.pause();
    d.pause();
    o.currentTime = 0;
    d.currentTime = 0;
    document.getElementById("btnVvSyncPlay").textContent = "同步播放";
  });

  // AI 智能体问答抽屉
  document.getElementById("btnToggleAiChat").addEventListener("click", () =>
    document.getElementById("aiChatDrawer").classList.toggle("hidden")
  );
  document.getElementById("btnCloseAiChat").addEventListener("click", () =>
    document.getElementById("aiChatDrawer").classList.add("hidden")
  );
  document.querySelectorAll(".chat-quick button").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("chatInput").value = btn.dataset.q;
      document.getElementById("chatForm").requestSubmit();
    });
  });
  document.getElementById("chatForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("chatInput");
    const q = input.value.trim();
    if (!q) return;
    const scope = buildSearchFilters();
    const missionLabel = document.getElementById("fMissionId").selectedOptions[0]?.textContent || "全部项目";
    input.value = "";

    const box = document.getElementById("chatMessages");
    const userDiv = document.createElement("div");
    userDiv.className = "chat-msg chat-user";
    userDiv.textContent = "[" + missionLabel + "] " + q;
    box.appendChild(userDiv);

    const botDiv = document.createElement("div");
    botDiv.className = "chat-msg chat-bot";
    botDiv.textContent = "正在检索数据库并生成回答...";
    box.appendChild(botDiv);
    box.scrollTop = box.scrollHeight;

    try {
      const res = await apiFetch("/api/ai/chat", {
        method: "POST",
        jsonBody: { question: q, filters: scope },
      });
      botDiv.innerHTML = renderSimpleMarkdown(res.answer_markdown || "");
      if (res.related_codes && res.related_codes.length) {
        const pills = document.createElement("div");
        pills.className = "chat-codes";
        res.related_codes.forEach((code) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "code-pill";
          b.textContent = code;
          b.addEventListener("click", () => selectRecord(code, true));
          pills.appendChild(b);
        });
        botDiv.appendChild(pills);
      }
    } catch (err) {
      botDiv.textContent = `问答失败: ${err.message}`;
    }
    box.scrollTop = box.scrollHeight;
  });
}

// ============================================================================
// 启动入口
// ============================================================================
window.addEventListener("DOMContentLoaded", async () => {
  initMaps();
  initWorkbenchLayout();
  init3dCanvas();
  scene3dCtrl = createScene3dController({
    getState: () => state,
    getPointColor,
    onSelectRecord: (code) => selectRecord(code, false),
  });
  tiles3dCtrl = createTiles3dController({
    getState: () => state,
    getPointColor,
    onSelectRecord: (code) => selectRecord(code, false),
  });
  compareModalCtrl = initCompareModal();
  bindEvents();

  if (state.token) {
    try {
      state.user = await apiFetch("/api/auth/me");
      updateAuthUI();
      await loadInitialData();
      return;
    } catch {
      state.token = "";
      state.user = null;
      sessionStorage.removeItem("uav_token");
    }
  }
  updateAuthUI();
});
