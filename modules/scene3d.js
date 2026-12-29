"use strict";

import { escapeHtml } from "./markdown.js";

// ============================================================================
// Three.js WebGL 三维实景建模引擎（湘潭大学默认模型 + 真实无人机 .glb/.gltf 热替换）
// ============================================================================
const DEG2RAD = Math.PI / 180;

function lonLatAltToEnu(lon, lat, relAlt, anchor) {
  const aLon = Number(anchor?.longitude ?? 112.8502);
  const aLat = Number(anchor?.latitude ?? 27.8855);
  const cosLat = Math.cos(aLat * DEG2RAD);
  const x = (Number(lon) - aLon) * 111320.0 * cosLat;
  const z = -(Number(lat) - aLat) * 110816.0;
  const y = Math.max(2.0, Number(relAlt ?? 80.0));
  return { x, y, z };
}

export function createScene3dController({
  getState,
  getPointColor,
  onSelectRecord,
}) {
  const container = document.getElementById("scene3dCanvasWrap");
  const tooltipEl = document.getElementById("scene3dTooltip");
  const labelsOverlay = document.getElementById("scene3dLandmarks");
  const statusEl = document.getElementById("scene3dStatus");

  let renderer = null;
  let scene = null;
  let camera = null;
  let controls = null;
  let modelRoot = null;
  let overlayGroup = null;
  let gridHelper = null;
  let droneGroup = null;
  let raycaster = null;
  let pointer = null;
  let rafId = null;
  let initialized = false;
  let activeModelMeta = null;
  let loadedModelKey = null;
  let showLandmarks = true;
  let showGrid = true;
  let interactiveMeshes = [];
  let pointerDownPos = null;

  function ensureInitialized() {
    if (initialized) return true;
    if (!container || typeof window.THREE === "undefined") {
      if (statusEl) statusEl.textContent = "WebGL / Three.js 库未加载，请刷新重试";
      return false;
    }
    const THREE = window.THREE;
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b1628);
    scene.fog = new THREE.FogExp2(0x0b1628, 0.00085);

    const rect = container.getBoundingClientRect();
    const w = Math.max(320, rect.width || 800);
    const h = Math.max(240, rect.height || 500);

    camera = new THREE.PerspectiveCamera(48, w / h, 1, 5000);
    camera.position.set(220, 175, 250);

    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h);
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(renderer.domElement);

    controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.minDistance = 25;
    controls.maxDistance = 1200;
    controls.target.set(-15, 16, 10);
    controls.update();

    // 灯光系统（天空半球光 + 太阳平行光 + 辅助补光）
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x334155, 0.9);
    hemi.position.set(0, 300, 0);
    scene.add(hemi);

    const sun = new THREE.DirectionalLight(0xfffbeb, 1.15);
    sun.position.set(180, 260, 160);
    sun.castShadow = true;
    sun.shadow.mapSize.width = 2048;
    sun.shadow.mapSize.height = 2048;
    sun.shadow.camera.near = 20;
    sun.shadow.camera.far = 900;
    const d = 260;
    sun.shadow.camera.left = -d;
    sun.shadow.camera.right = d;
    sun.shadow.camera.top = d;
    sun.shadow.camera.bottom = -d;
    scene.add(sun);

    const fill = new THREE.DirectionalLight(0x93c5fd, 0.35);
    fill.position.set(-180, 120, -140);
    scene.add(fill);

    // 地面参考网格
    gridHelper = new THREE.GridHelper(500, 25, 0x38bdf8, 0x1e293b);
    gridHelper.position.y = 0.05;
    gridHelper.material.opacity = 0.28;
    gridHelper.material.transparent = true;
    scene.add(gridHelper);

    modelRoot = new THREE.Group();
    scene.add(modelRoot);

    overlayGroup = new THREE.Group();
    scene.add(overlayGroup);

    // 悬停无人机三维示意模型（联动当前选中点与巡飞回放）
    droneGroup = new THREE.Group();
    const bodyGeo = new THREE.BoxGeometry(4.4, 1.4, 4.4);
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0xfef08a, emissive: 0xca8a04, emissiveIntensity: 0.45 });
    droneGroup.add(new THREE.Mesh(bodyGeo, bodyMat));
    const armGeo = new THREE.BoxGeometry(10.5, 0.45, 0.7);
    const armMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc });
    const arm1 = new THREE.Mesh(armGeo, armMat);
    arm1.rotation.y = Math.PI / 4;
    const arm2 = new THREE.Mesh(armGeo, armMat);
    arm2.rotation.y = -Math.PI / 4;
    droneGroup.add(arm1, arm2);
    const rotorGeo = new THREE.CylinderGeometry(1.7, 1.7, 0.2, 12);
    const rotorMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.75 });
    [
      [3.5, 0.6, 3.5],
      [-3.5, 0.6, 3.5],
      [3.5, 0.6, -3.5],
      [-3.5, 0.6, -3.5],
    ].forEach(([rx, ry, rz]) => {
      const r = new THREE.Mesh(rotorGeo, rotorMat);
      r.position.set(rx, ry, rz);
      droneGroup.add(r);
    });
    droneGroup.visible = false;
    scene.add(droneGroup);

    raycaster = new THREE.Raycaster();
    pointer = new THREE.Vector2();

    // 点击拾取 & 悬停提示
    renderer.domElement.addEventListener("pointerdown", (e) => {
      pointerDownPos = { x: e.clientX, y: e.clientY };
    });
    renderer.domElement.addEventListener("pointerup", (e) => {
      if (!pointerDownPos) return;
      const dist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
      pointerDownPos = null;
      if (dist > 6) return;
      const hit = pickInspectionMesh(e.clientX, e.clientY);
      if (hit?.userData?.record_code && onSelectRecord) {
        onSelectRecord(hit.userData.record_code);
      }
    });
    renderer.domElement.addEventListener("pointermove", (e) => {
      if (!tooltipEl) return;
      const hit = pickInspectionMesh(e.clientX, e.clientY);
      if (hit?.userData?.item) {
        const it = hit.userData.item;
        const rect2 = container.getBoundingClientRect();
        tooltipEl.classList.remove("hidden");
        tooltipEl.style.left = `${e.clientX - rect2.left + 12}px`;
        tooltipEl.style.top = `${e.clientY - rect2.top + 12}px`;
        tooltipEl.innerHTML =
          `<b>${escapeHtml(it.record_code)}</b><br>` +
          `${escapeHtml(it.file_name)}<br>` +
          `航高: ${escapeHtml(it.relative_altitude)}m · ${escapeHtml(it.capture_time.slice(0, 19))}`;
        renderer.domElement.style.cursor = "pointer";
      } else {
        tooltipEl.classList.add("hidden");
        renderer.domElement.style.cursor = "grab";
      }
    });

    initialized = true;
    startLoop();
    return true;
  }

  function pickInspectionMesh(clientX, clientY) {
    if (!renderer || !camera || !interactiveMeshes.length) return null;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(interactiveMeshes, false);
    return hits.length ? hits[0].object : null;
  }

  function projectLandmarks() {
    if (!labelsOverlay || !camera || !renderer) return;
    const landmarks = activeModelMeta?.landmarks || [];
    if (!showLandmarks || !landmarks.length) {
      labelsOverlay.innerHTML = "";
      return;
    }
    const THREE = window.THREE;
    const w = renderer.domElement.clientWidth;
    const h = renderer.domElement.clientHeight;
    if (!w || !h) return;

    const existing = labelsOverlay.children;
    if (existing.length !== landmarks.length) {
      labelsOverlay.innerHTML = landmarks
        .map((lm) => `<div class="scene3d-landmark-tag">${escapeHtml(lm.name)}</div>`)
        .join("");
    }
    for (let i = 0; i < landmarks.length; i++) {
      const lm = landmarks[i];
      const tagEl = labelsOverlay.children[i];
      if (!tagEl) continue;
      const v = new THREE.Vector3(Number(lm.x || 0), Number(lm.y || 15), Number(lm.z || 0));
      v.project(camera);
      if (v.z > 1 || v.z < -1) {
        tagEl.style.display = "none";
        continue;
      }
      const sx = (v.x * 0.5 + 0.5) * w;
      const sy = (-v.y * 0.5 + 0.5) * h;
      if (sx < -40 || sx > w + 40 || sy < -20 || sy > h + 20) {
        tagEl.style.display = "none";
        continue;
      }
      tagEl.style.display = "block";
      tagEl.style.transform = `translate(-50%, -100%) translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px)`;
    }
  }

  function startLoop() {
    if (rafId !== null) return;
    const tick = () => {
      rafId = requestAnimationFrame(tick);
      if (!renderer || !scene || !camera) return;
      const st = getState();
      if (st.viewMode !== "3d_scene") return;
      controls?.update();
      if (droneGroup?.visible) {
        droneGroup.rotation.y += 0.025;
      }
      renderer.render(scene, camera);
      projectLandmarks();
    };
    tick();
  }

  function clearGroup(grp) {
    if (!grp) return;
    while (grp.children.length) {
      const obj = grp.children.pop();
      obj.traverse?.((node) => {
        if (node.geometry) node.geometry.dispose?.();
        if (node.material) {
          if (Array.isArray(node.material)) node.material.forEach((m) => m.dispose?.());
          else node.material.dispose?.();
        }
      });
    }
  }

  function applyModelTransform(obj, meta) {
    const tf = meta?.transform || {};
    const s = Number(tf.scale ?? 1.0) || 1.0;
    obj.scale.set(s, s, s);
    obj.rotation.set(0, Number(tf.rotation_y_deg || 0) * DEG2RAD, 0);
    obj.position.set(Number(tf.offset_x || 0), Number(tf.offset_y || 0), Number(tf.offset_z || 0));
  }

  function loadModel(meta, forceReload = false) {
    if (!ensureInitialized() || !meta) return;
    activeModelMeta = meta;
    const key = `${meta.id}|${meta.url}|${JSON.stringify(meta.transform || {})}|${JSON.stringify(meta.anchor || {})}`;
    if (!forceReload && loadedModelKey === key) {
      syncOverlays();
      return;
    }
    loadedModelKey = key;
    clearGroup(modelRoot);
    if (statusEl) {
      statusEl.textContent = `正在加载三维模型：${meta.name}...`;
    }

    const THREE = window.THREE;
    const loader = new THREE.GLTFLoader();
    loader.load(
      meta.url,
      (gltf) => {
        const root = gltf.scene;
        root.traverse((node) => {
          if (node.isMesh) {
            node.castShadow = true;
            node.receiveShadow = true;
          }
        });
        applyModelTransform(root, meta);
        modelRoot.add(root);
        if (statusEl) {
          const tag = meta.is_placeholder ? "概念占位模型（支持后期上传真实航测 .glb 替换）" : "用户自定义真实航测模型";
          statusEl.textContent = `${meta.name} · ${tag}`;
        }
        syncOverlays();
      },
      undefined,
      (err) => {
        if (statusEl) {
          statusEl.textContent = `三维模型加载失败：${err?.message || "请检查 .glb 文件格式"}`;
        }
      }
    );
  }

  function syncOverlays() {
    if (!initialized || !overlayGroup) return;
    const THREE = window.THREE;
    clearGroup(overlayGroup);
    interactiveMeshes = [];
    if (droneGroup) droneGroup.visible = false;

    const st = getState();
    const anchor = activeModelMeta?.anchor || { longitude: 112.8502, latitude: 27.8855, base_elevation_m: 39.0 };
    const maxRadiusM = 2800; // 仅在当前校园实景周边 2.8km 内渲染无人机航线与点位，避免跨城点位拉变形

    // 1. 叠加真实无人机三维航线
    if (st.showFullTrack && Array.isArray(st.missionTracks)) {
      const lineMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.88 });
      st.missionTracks.forEach((trk) => {
        const pts3 = [];
        (trk.points || []).forEach((tp) => {
          const p = lonLatAltToEnu(tp[0], tp[1], tp[2], anchor);
          if (Math.hypot(p.x, p.z) <= maxRadiusM) {
            pts3.push(new THREE.Vector3(p.x, p.y, p.z));
          }
        });
        if (pts3.length >= 2) {
          const geo = new THREE.BufferGeometry().setFromPoints(pts3);
          overlayGroup.add(new THREE.Line(geo, lineMat));
        }
      });
    }

    // 2. 叠加三维悬停拍摄点位与地面高程引导线
    const items = st.items || [];
    const sphereNormal = new THREE.SphereGeometry(2.6, 14, 14);
    const sphereSelected = new THREE.SphereGeometry(4.2, 16, 16);
    let visibleInScene = 0;

    items.forEach((item) => {
      const p = lonLatAltToEnu(item.longitude, item.latitude, item.relative_altitude, anchor);
      if (Math.hypot(p.x, p.z) > maxRadiusM) return;
      visibleInScene += 1;

      const isSel = item.record_code === st.selectedCode;
      const colorHex = getPointColor(item, isSel);
      const mat = new THREE.MeshStandardMaterial({
        color: colorHex,
        emissive: isSel ? 0xef4444 : colorHex,
        emissiveIntensity: isSel ? 0.65 : 0.25,
        roughness: 0.35,
      });
      const mesh = new THREE.Mesh(isSel ? sphereSelected : sphereNormal, mat);
      mesh.position.set(p.x, p.y, p.z);
      mesh.userData = { record_code: item.record_code, item };
      overlayGroup.add(mesh);
      interactiveMeshes.push(mesh);

      // 垂直投影引导线（选中点金色高亮，普通点淡色半透明）
      const dropGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(p.x, p.y, p.z),
        new THREE.Vector3(p.x, 0.4, p.z),
      ]);
      const dropMat = new THREE.LineBasicMaterial({
        color: isSel ? 0xfde047 : 0x94a3b8,
        transparent: true,
        opacity: isSel ? 0.92 : 0.26,
      });
      overlayGroup.add(new THREE.Line(dropGeo, dropMat));

      if (isSel && droneGroup) {
        droneGroup.position.set(p.x, p.y + 5.5, p.z);
        droneGroup.visible = true;
      }
    });

    const countBadge = document.getElementById("scene3dPointBadge");
    if (countBadge) {
      countBadge.textContent = `场景内联动航拍点：${visibleInScene} / ${items.length}`;
    }
  }

  function resize() {
    if (!initialized || !renderer || !camera || !container) return;
    const rect = container.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    camera.aspect = rect.width / rect.height;
    camera.updateProjectionMatrix();
    renderer.setSize(rect.width, rect.height);
  }

  function resetCamera() {
    if (!camera || !controls) return;
    camera.position.set(220, 175, 250);
    controls.target.set(-15, 16, 10);
    controls.update();
  }

  function flyToSelected() {
    if (!initialized || !camera || !controls) return;
    const st = getState();
    const item = st.itemsByCode?.get(st.selectedCode);
    if (!item) {
      resetCamera();
      return;
    }
    const anchor = activeModelMeta?.anchor || { longitude: 112.8502, latitude: 27.8855 };
    const p = lonLatAltToEnu(item.longitude, item.latitude, item.relative_altitude, anchor);
    if (Math.hypot(p.x, p.z) > 2800) return;
    controls.target.set(p.x, Math.max(12, p.y * 0.45), p.z);
    camera.position.set(p.x + 115, p.y + 65, p.z + 115);
    controls.update();
  }

  function toggleLandmarks() {
    showLandmarks = !showLandmarks;
    projectLandmarks();
    return showLandmarks;
  }

  function toggleGrid() {
    showGrid = !showGrid;
    if (gridHelper) gridHelper.visible = showGrid;
    return showGrid;
  }

  return {
    ensureInitialized,
    loadModel,
    syncOverlays,
    resize,
    resetCamera,
    flyToSelected,
    toggleLandmarks,
    toggleGrid,
  };
}
