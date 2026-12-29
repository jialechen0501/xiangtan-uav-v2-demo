"use strict";

// ============================================================================
// CesiumJS 3D Tiles (tileset.json) 实景三维引擎（适配大疆智图 DJI Terra .b3dm）
// 按需懒加载 CesiumJS，免 Ion Token，支持本地/大疆压缩包/远程 URL 及航线联动
// ============================================================================
const CESIUM_SOURCES = [
  {
    base: "https://cesium.com/downloads/cesiumjs/releases/1.114/Build/Cesium/",
    js: "https://cesium.com/downloads/cesiumjs/releases/1.114/Build/Cesium/Cesium.js",
    css: "https://cesium.com/downloads/cesiumjs/releases/1.114/Build/Cesium/Widgets/widgets.css",
  },
  {
    base: "https://cdn.jsdelivr.net/npm/cesium@1.114.0/Build/Cesium/",
    js: "https://cdn.jsdelivr.net/npm/cesium@1.114.0/Build/Cesium/Cesium.js",
    css: "https://cdn.jsdelivr.net/npm/cesium@1.114.0/Build/Cesium/Widgets/widgets.css",
  },
  {
    base: "https://unpkg.com/cesium@1.114.0/Build/Cesium/",
    js: "https://unpkg.com/cesium@1.114.0/Build/Cesium/Cesium.js",
    css: "https://unpkg.com/cesium@1.114.0/Build/Cesium/Widgets/widgets.css",
  },
];

let cesiumLoadPromise = null;

function loadScriptOnce(src, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      s.remove();
      reject(new Error(`加载超时: ${src}`));
    }, timeoutMs);
    s.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    s.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.remove();
      reject(new Error(`加载失败: ${src}`));
    };
    document.head.appendChild(s);
  });
}

function loadCssOnce(href) {
  if (document.querySelector(`link[data-cesium-css="${href}"]`)) return;
  const l = document.createElement("link");
  l.rel = "stylesheet";
  l.href = href;
  l.dataset.cesiumCss = href;
  document.head.appendChild(l);
}

async function ensureCesiumLoaded(onStatus) {
  if (typeof window.Cesium !== "undefined") return window.Cesium;
  if (cesiumLoadPromise) return cesiumLoadPromise;

  cesiumLoadPromise = (async () => {
    let lastErr = null;
    for (const src of CESIUM_SOURCES) {
      try {
        onStatus?.("正在按需加载 CesiumJS 3D Tiles 引擎...");
        window.CESIUM_BASE_URL = src.base;
        loadCssOnce(src.css);
        await loadScriptOnce(src.js);
        if (typeof window.Cesium !== "undefined") {
          return window.Cesium;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    cesiumLoadPromise = null;
    throw lastErr || new Error("无法加载 CesiumJS，请检查网络连接");
  })();
  return cesiumLoadPromise;
}

export function createTiles3dController({ getState, getPointColor, onSelectRecord }) {
  const container = document.getElementById("tiles3dContainer");
  const statusEl = document.getElementById("tiles3dStatus");
  let viewer = null;
  let activeTileset = null;
  let activeMeta = null;
  let loadedKey = null;
  let overlayEntities = [];
  let clickHandler = null;

  function setStatus(msg) {
    if (statusEl) statusEl.textContent = msg;
  }

  async function ensureViewer() {
    if (viewer) return viewer;
    if (!container) throw new Error("未找到 3D Tiles 容器");
    const Cesium = await ensureCesiumLoaded(setStatus);
    Cesium.Ion.defaultAccessToken = "";

    viewer = new Cesium.Viewer(container, {
      baseLayer: false,
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      infoBox: false,
      sceneModePicker: false,
      selectionIndicator: false,
      timeline: false,
      animation: false,
      navigationHelpButton: false,
      fullscreenButton: false,
      creditContainer: document.createElement("div"),
      terrainProvider: new Cesium.EllipsoidTerrainProvider(),
    });

    // 加载高德卫星影像底图（无需任何 Token）
    const gaodeProvider = new Cesium.UrlTemplateImageryProvider({
      url: "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}",
      subdomains: ["1", "2", "3", "4"],
      maximumLevel: 18,
    });
    viewer.imageryLayers.addImageryProvider(gaodeProvider);
    viewer.scene.globe.depthTestAgainstTerrain = false;

    // 绑定三维点位点击事件，联动右侧实拍详情窗
    clickHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    clickHandler.setInputAction((movement) => {
      const picked = viewer.scene.pick(movement.position);
      const code = picked?.id?.properties?.record_code?.getValue?.();
      if (code && onSelectRecord) {
        onSelectRecord(code);
      }
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

    return viewer;
  }

  function applyHeightOffset(tileset, heightOffsetM) {
    const Cesium = window.Cesium;
    if (!Cesium || !tileset) return;
    const h = Number(heightOffsetM || 0);
    if (Math.abs(h) < 1e-3) {
      tileset.modelMatrix = Cesium.Matrix4.IDENTITY;
      return;
    }
    const cartographic = Cesium.Cartographic.fromCartesian(tileset.boundingSphere.center);
    const surface = Cesium.Cartesian3.fromRadians(cartographic.longitude, cartographic.latitude, 0.0);
    const offset = Cesium.Cartesian3.fromRadians(cartographic.longitude, cartographic.latitude, h);
    const translation = Cesium.Cartesian3.subtract(offset, surface, new Cesium.Cartesian3());
    tileset.modelMatrix = Cesium.Matrix4.fromTranslation(translation);
  }

  async function loadTileset(meta, forceReload = false) {
    if (!meta || !meta.url) return;
    activeMeta = meta;
    const key = `${meta.id}|${meta.url}|${meta.height_offset_m || 0}|${meta.maximum_screen_space_error || 16}`;
    try {
      const v = await ensureViewer();
      const Cesium = window.Cesium;
      if (!forceReload && loadedKey === key && activeTileset) {
        syncOverlays();
        return;
      }
      loadedKey = key;
      if (activeTileset) {
        v.scene.primitives.remove(activeTileset);
        activeTileset = null;
      }
      setStatus(`正在流式加载 3D Tiles：${meta.name}...`);
      const tileset = await Cesium.Cesium3DTileset.fromUrl(meta.url, {
        maximumScreenSpaceError: Number(meta.maximum_screen_space_error || 16),
      });
      v.scene.primitives.add(tileset);
      activeTileset = tileset;
      applyHeightOffset(tileset, meta.height_offset_m);

      await v.zoomTo(
        tileset,
        new Cesium.HeadingPitchRange(Cesium.Math.toRadians(20), Cesium.Math.toRadians(-35), Math.max(180, tileset.boundingSphere.radius * 2.1))
      );
      setStatus(`${meta.name} · 已就绪（高程偏移 ${Number(meta.height_offset_m || 0)} m）`);
      syncOverlays();
    } catch (err) {
      loadedKey = null;
      setStatus(`3D Tiles 加载失败：${err?.message || "请检查 tileset.json 路径或跨域配置"}`);
    }
  }

  function syncOverlays() {
    if (!viewer || typeof window.Cesium === "undefined") return;
    const Cesium = window.Cesium;
    overlayEntities.forEach((e) => viewer.entities.remove(e));
    overlayEntities = [];

    const st = getState();
    const baseElev = Number(activeMeta?.anchor?.base_elevation_m ?? 39.0);
    const hOff = Number(activeMeta?.height_offset_m ?? 0.0);

    // 1. 叠加无人机真实三维航线
    if (st.showFullTrack && Array.isArray(st.missionTracks)) {
      st.missionTracks.forEach((trk) => {
        const coords = [];
        (trk.points || []).forEach((tp) => {
          coords.push(Number(tp[0]), Number(tp[1]), baseElev + hOff + Number(tp[2] || 80));
        });
        if (coords.length >= 6) {
          const ent = viewer.entities.add({
            polyline: {
              positions: Cesium.Cartesian3.fromDegreesArrayHeights(coords),
              width: 3,
              material: Cesium.Color.fromCssColorString("#38bdf8").withAlpha(0.9),
            },
          });
          overlayEntities.push(ent);
        }
      });
    }

    // 2. 叠加三维无人机航拍点位与高程垂线
    (st.items || []).forEach((item) => {
      const lon = Number(item.longitude);
      const lat = Number(item.latitude);
      const alt = Number(item.absolute_altitude || (baseElev + Number(item.relative_altitude || 80))) + hOff;
      const isSel = item.record_code === st.selectedCode;
      const colorCss = getPointColor(item, isSel);
      const ent = viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(lon, lat, alt),
        properties: { record_code: item.record_code },
        point: {
          pixelSize: isSel ? 13 : 8,
          color: Cesium.Color.fromCssColorString(colorCss),
          outlineColor: isSel ? Cesium.Color.YELLOW : Cesium.Color.WHITE,
          outlineWidth: isSel ? 2.5 : 1.5,
        },
        polyline: isSel
          ? {
              positions: Cesium.Cartesian3.fromDegreesArrayHeights([lon, lat, alt, lon, lat, baseElev + hOff]),
              width: 2,
              material: new Cesium.PolylineDashMaterialProperty({ color: Cesium.Color.YELLOW }),
            }
          : undefined,
      });
      overlayEntities.push(ent);
    });
  }

  function flyToTileset() {
    if (!viewer || !activeTileset || typeof window.Cesium === "undefined") return;
    const Cesium = window.Cesium;
    viewer.zoomTo(
      activeTileset,
      new Cesium.HeadingPitchRange(Cesium.Math.toRadians(20), Cesium.Math.toRadians(-35), Math.max(180, activeTileset.boundingSphere.radius * 2.1))
    );
  }

  function flyToSelected() {
    if (!viewer || typeof window.Cesium === "undefined") return;
    const Cesium = window.Cesium;
    const st = getState();
    const item = st.itemsByCode?.get(st.selectedCode);
    if (!item) {
      flyToTileset();
      return;
    }
    const baseElev = Number(activeMeta?.anchor?.base_elevation_m ?? 39.0);
    const alt = Number(item.absolute_altitude || (baseElev + Number(item.relative_altitude || 80)));
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(Number(item.longitude), Number(item.latitude) - 0.0012, alt + 110),
      orientation: {
        heading: Cesium.Math.toRadians(0),
        pitch: Cesium.Math.toRadians(-35),
        roll: 0.0,
      },
      duration: 1.0,
    });
  }

  function resize() {
    viewer?.resize();
  }

  return {
    loadTileset,
    syncOverlays,
    flyToTileset,
    flyToSelected,
    resize,
  };
}
