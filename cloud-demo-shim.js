"use strict";

// ============================================================================
// 湘潭市无人机巡检数据管理系统 v2.0 — 云端免安装静态演示适配层 (GitHub Pages)
// 透明拦截 /api/* 请求，在浏览器端基于真实导出的湘潭市 40 条航拍实测数据、
// 预置 YOLO 检测标注图、3D 校园 .glb 与 3D Tiles 完整驱动全部功能。
// ============================================================================
(function initCloudDemoShim() {
  const ORIG_FETCH = window.fetch.bind(window);
  const DEMO_TOKEN_ADMIN = "cloud_demo_admin_token";
  const DEMO_TOKEN_VIEWER = "cloud_demo_viewer_token";

  // 首次访问免密自动进入管理员体验模式（仍可点右上角「切换」体验登录页）
  if (!sessionStorage.getItem("uav_token") && !sessionStorage.getItem("uav_cloud_logged_out")) {
    sessionStorage.setItem("uav_token", DEMO_TOKEN_ADMIN);
  }

  // 内存中缓存本地上传图片（加速即时预览），同时同步上传至 Supabase Storage 供所有电脑/手机共享
  const uploadedMediaMap = new Map(); // relPath -> dataUrl

  // ============================================================================
  // Supabase 云端多端实时同步引擎（Postgres + Storage uav-media）
  // 任意电脑/手机新建项目、上传航拍图、运行 AI 推理与复核均持久化至云端，多端立即可见
  // ============================================================================
  const SUPABASE_URL = "https://wkatvcomsdirqkpjiuue.supabase.co";
  const SUPABASE_KEY = "sb_publishable_fucJb_pMGwemUzaSJY9VLw_KZDpDlgo";
  const SUPABASE_BUCKET = "uav-media";

  async function sbRest(path, { method = "GET", body, prefer } = {}) {
    const headers = { apikey: SUPABASE_KEY };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (prefer) headers["Prefer"] = prefer;
    const resp = await ORIG_FETCH(`${SUPABASE_URL}/rest/v1/${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`云端同步失败 (${resp.status}): ${text.slice(0, 180)}`);
    }
    return text ? JSON.parse(text) : null;
  }

  function dataUrlToBlob(dataUrl) {
    const parts = String(dataUrl).split(",");
    const mime = (parts[0].match(/data:([^;]+);/) || [])[1] || "image/jpeg";
    const bin = atob(parts[1] || "");
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  async function prepareImageBlobForCloud(fileOrDataUrl, maxEdge = 2400, quality = 0.86) {
    // 若本身是 <= 2.2MB 的 JPEG File，直接原图上传（零损耗、秒传）
    if (typeof fileOrDataUrl !== "string" && fileOrDataUrl instanceof Blob) {
      if (fileOrDataUrl.size <= 2200000 && /jpeg|jpg/i.test(fileOrDataUrl.type || "")) {
        return fileOrDataUrl;
      }
      const dataUrl = await readFileAsDataUrl(fileOrDataUrl);
      return prepareImageBlobForCloud(dataUrl, maxEdge, quality);
    }
    const rawBlob = dataUrlToBlob(fileOrDataUrl);
    if (rawBlob.size <= 2200000 && /jpeg|jpg/i.test(rawBlob.type || "")) {
      return rawBlob;
    }
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (Math.max(w, h) > maxEdge) {
            const scale = maxEdge / Math.max(w, h);
            w = Math.round(w * scale);
            h = Math.round(h * scale);
          }
          const cv = document.createElement("canvas");
          cv.width = w;
          cv.height = h;
          cv.getContext("2d").drawImage(img, 0, 0, w, h);
          cv.toBlob((b) => resolve(b || rawBlob), "image/jpeg", quality);
        } catch {
          resolve(rawBlob);
        }
      };
      img.onerror = () => resolve(rawBlob);
      img.src = fileOrDataUrl;
    });
  }

  async function uploadImageToSupabase(fileOrDataUrl, folder = "uploads", prefix = "uav") {
    const blob = await prepareImageBlobForCloud(fileOrDataUrl);
    const d = new Date();
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
    const safePrefix = String(prefix || "uav").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "uav";
    const rand = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const objKey = `${folder}/${ymd}/${safePrefix}_${rand}.jpg`;
    const resp = await ORIG_FETCH(`${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${objKey}`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_KEY,
        "Content-Type": blob.type || "image/jpeg",
        "x-upsert": "true",
      },
      body: blob,
    });
    if (!resp.ok) {
      const errTxt = await resp.text();
      throw new Error(`云端图片上传失败 (${resp.status}): ${errTxt.slice(0, 160)}`);
    }
    return `${SUPABASE_URL}/storage/v1/object/public/${SUPABASE_BUCKET}/${objKey}`;
  }

  function hydrateCloudDb(target, devices, missions, records, reports) {
    const devList = (devices || []).map((d) => ({ ...d, record_count: 0 }));
    const devMap = new Map(devList.map((d) => [Number(d.id), d]));
    const misList = (missions || []).map((m) => ({
      ...m,
      area_name: m.area_name || m.region_name || "",
      region_name: m.region_name || m.area_name || "",
      record_count: 0,
    }));
    const misMap = new Map(misList.map((m) => [Number(m.id), m]));

    const recList = (records || []).map((r) => {
      const mis = r.mission_id != null ? misMap.get(Number(r.mission_id)) : null;
      const dev = r.device_id != null ? devMap.get(Number(r.device_id)) : null;
      if (mis) mis.record_count += 1;
      if (dev) dev.record_count += 1;
      return {
        ...r,
        mission_code: mis?.mission_code || r.mission_code || "",
        mission_name: mis?.mission_name || r.mission_name || "",
        area_name: mis?.area_name || mis?.region_name || r.area_name || "",
        region_name: mis?.region_name || mis?.area_name || r.region_name || "",
        device_model: dev?.model_name || r.device_model || r.device_name || "无人机设备",
        device_name: dev?.model_name || r.device_name || r.device_model || "无人机设备",
        marker_color: dev?.marker_color || r.marker_color || "#2563eb",
      };
    });

    const tracks = [];
    for (const m of misList) {
      const sub = recList
        .filter((r) => Number(r.mission_id) === Number(m.id))
        .sort((a, b) => String(a.capture_time || "").localeCompare(String(b.capture_time || "")));
      if (sub.length) {
        tracks.push({
          mission_id: m.id,
          mission_name: m.mission_name,
          points: sub.map((r) => [r.longitude, r.latitude, r.relative_altitude || 60]),
        });
      }
    }

    target.devices = devList;
    target.missions = misList;
    target.records = recList;
    target.tracks = tracks;
    target.reports = (reports || []).map((rp) => ({
      ...rp,
      detection_summary: rp.detection_summary || {},
    }));
    target._nextReportId = Math.max(200, ...target.reports.map((r) => Number(r.id) || 0)) + 1;
    target._cloudSynced = true;
    target._lastSyncAt = Date.now();
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ""));
      fr.onerror = () => reject(new Error("读取图片失败"));
      fr.readAsDataURL(file);
    });
  }

  // 纯前端解析标准 JPEG 二进制 EXIF（兼容大疆全系、奥特尔及手机 GPS IFD + 拍摄时间 + 相机型号）
  function parseJpegExifBinary(buf) {
    const res = { lat: null, lon: null, absAlt: null, model: null, captureTime: null };
    try {
      const view = new DataView(buf);
      if (view.byteLength < 12 || view.getUint16(0, false) !== 0xffd8) return res;
      let off = 2;
      while (off + 4 < view.byteLength) {
        if (view.getUint8(off) !== 0xff) break;
        const marker = view.getUint8(off + 1);
        if (marker === 0xda || marker === 0xd9) break;
        const segLen = view.getUint16(off + 2, false);
        if (segLen < 2 || off + 2 + segLen > view.byteLength) break;
        if (
          marker === 0xe1 &&
          segLen > 14 &&
          view.getUint32(off + 4, false) === 0x45786966 && // "Exif"
          view.getUint16(off + 8, false) === 0x0000
        ) {
          const tiffStart = off + 10;
          const le = view.getUint16(tiffStart, false) === 0x4949; // "II" vs "MM"
          const u16 = (p) => view.getUint16(p, le);
          const u32 = (p) => view.getUint32(p, le);
          const readAscii = (valOff, cnt) => {
            const start = cnt <= 4 ? valOff : tiffStart + u32(valOff);
            if (start < 0 || start + cnt > view.byteLength) return "";
            let s = "";
            for (let i = 0; i < cnt; i++) {
              const ch = view.getUint8(start + i);
              if (ch === 0) break;
              s += String.fromCharCode(ch);
            }
            return s.trim();
          };
          const readRat = (p) => {
            if (p + 8 > view.byteLength) return NaN;
            const num = u32(p);
            const den = u32(p + 4);
            return den ? num / den : NaN;
          };
          const readIfd = (ifdRel) => {
            const base = tiffStart + ifdRel;
            if (base + 2 > view.byteLength) return {};
            const count = u16(base);
            const map = {};
            for (let i = 0; i < count; i++) {
              const e = base + 2 + i * 12;
              if (e + 12 > view.byteLength) break;
              const tag = u16(e);
              const type = u16(e + 2);
              const cnt = u32(e + 4);
              map[tag] = { type, cnt, valOff: e + 8 };
            }
            return map;
          };

          const ifd0 = readIfd(u32(tiffStart + 4));
          if (ifd0[0x0110]) res.model = readAscii(ifd0[0x0110].valOff, ifd0[0x0110].cnt) || null;
          if (ifd0[0x0132]) res.captureTime = readAscii(ifd0[0x0132].valOff, ifd0[0x0132].cnt) || null;

          if (ifd0[0x8769]) {
            const exifIfd = readIfd(u32(ifd0[0x8769].valOff));
            const dtEnt = exifIfd[0x9003] || exifIfd[0x9004];
            if (dtEnt) {
              const dtStr = readAscii(dtEnt.valOff, dtEnt.cnt);
              if (dtStr) res.captureTime = dtStr;
            }
          }

          if (ifd0[0x8825]) {
            const gps = readIfd(u32(ifd0[0x8825].valOff));
            const readDms = (tag) => {
              const ent = gps[tag];
              if (!ent || ent.cnt < 3) return null;
              const p = tiffStart + u32(ent.valOff);
              const d = readRat(p), m = readRat(p + 8), s = readRat(p + 16);
              if (!Number.isFinite(d) || !Number.isFinite(m) || !Number.isFinite(s)) return null;
              return d + m / 60 + s / 3600;
            };
            const latV = readDms(2);
            const lonV = readDms(4);
            const latRef = gps[1] ? readAscii(gps[1].valOff, gps[1].cnt).toUpperCase() : "N";
            const lonRef = gps[3] ? readAscii(gps[3].valOff, gps[3].cnt).toUpperCase() : "E";
            if (latV !== null && Math.abs(latV) > 0.01) res.lat = Number((latRef === "S" ? -latV : latV).toFixed(8));
            if (lonV !== null && Math.abs(lonV) > 0.01) res.lon = Number((lonRef === "W" ? -lonV : lonV).toFixed(8));
            if (gps[6]) {
              const altP = tiffStart + u32(gps[6].valOff);
              const altV = readRat(altP);
              if (Number.isFinite(altV)) {
                const altRef = gps[5] ? view.getUint8(gps[5].valOff) : 0;
                res.absAlt = Number((altRef === 1 ? -altV : altV).toFixed(3));
              }
            }
          }
          break;
        }
        off += 2 + segLen;
      }
    } catch {}
    return res;
  }

  // 纯前端多机型航拍照片元数据解析：完整兼容大疆御3/精灵4 RTK (GpsLongtitude 拼写) 与标准 EXIF GPS IFD
  async function parseDjiXmpFromFile(file) {
    const out = {
      file_name: file?.name || "upload.jpg",
      has_gps: false,
      longitude: null,
      latitude: null,
      relative_altitude: null,
      absolute_altitude: null,
      gimbal_pitch: null,
      gimbal_yaw: null,
      rtk_flag: null,
      camera_model: "",
      capture_time: null,
      data_type: null,
      parse_source: "未在照片中检测到 GPS 坐标（请手动核对填写经纬度）",
    };
    if (!file || typeof file.slice !== "function") return out;
    try {
      // 扫描前 512KB，防止大图缩略图导致 XMP 块被截断
      const headBuf = await file.slice(0, 524288).arrayBuffer();
      const exif = parseJpegExifBinary(headBuf);
      const txt = new TextDecoder("latin1").decode(headBuf);
      const getAttr = (...keys) => {
        for (const k of keys) {
          const m = txt.match(new RegExp(`${k}="([^"]+)"`, "i")) || txt.match(new RegExp(`<${k}>([^<]+)<`, "i"));
          if (m && m[1].trim()) return m[1].trim();
        }
        return null;
      };
      const sources = [];
      let lat = parseFloat(getAttr("drone-dji:GpsLatitude", "drone-dji:GPSLatitude") || "");
      // 兼容大疆精灵 4 RTK 等机型的历史拼写 "GpsLongtitude"
      let lon = parseFloat(getAttr("drone-dji:GpsLongitude", "drone-dji:GpsLongtitude", "drone-dji:GPSLongitude") || "");
      const relAlt = parseFloat(getAttr("drone-dji:RelativeAltitude") || "");
      let absAlt = parseFloat(getAttr("drone-dji:AbsoluteAltitude") || "");
      const pitch = parseFloat(getAttr("drone-dji:GimbalPitchDegree") || "");
      const yaw = parseFloat(getAttr("drone-dji:GimbalYawDegree") || "");
      const rtk = parseInt(getAttr("drone-dji:RtkFlag") || "", 10);
      const model = getAttr("tiff:Model", "drone-dji:DroneModel") || exif.model || "";
      const cdate = getAttr("xmp:CreateDate", "exif:DateTimeOriginal") || exif.captureTime || "";

      if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) > 0.01 && Math.abs(lon) > 0.01) {
        out.latitude = Number(lat.toFixed(8));
        out.longitude = Number(lon.toFixed(8));
        out.has_gps = true;
        sources.push("DJI XMP");
      } else if (exif.lat !== null && exif.lon !== null) {
        out.latitude = exif.lat;
        out.longitude = exif.lon;
        out.has_gps = true;
        sources.push("EXIF GPS");
      }

      if (Number.isFinite(relAlt) && relAlt > 0) out.relative_altitude = Number(relAlt.toFixed(2));
      if (!Number.isFinite(absAlt) && exif.absAlt !== null) absAlt = exif.absAlt;
      if (Number.isFinite(absAlt)) out.absolute_altitude = Number(absAlt.toFixed(2));
      if (Number.isFinite(pitch)) {
        out.gimbal_pitch = Number(pitch.toFixed(1));
        out.data_type = pitch <= -80 ? "ortho_photo" : "oblique_photo";
      }
      if (Number.isFinite(yaw)) out.gimbal_yaw = Number(yaw.toFixed(1));
      if (Number.isFinite(rtk)) out.rtk_flag = rtk;
      if (model) out.camera_model = model;
      if (cdate) {
        out.capture_time = cdate.replace("T", " ").replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3").slice(0, 19);
      }
      if (out.has_gps) {
        out.parse_source = `已自动解析 ${sources.join("+")}（${out.camera_model || "航拍相机"} · ${out.longitude}, ${out.latitude}${out.relative_altitude ? ` · 航高 ${out.relative_altitude}m` : ""}）`;
      }
    } catch {}
    return out;
  }

  function getDeepSeekConfig() {
    try {
      const raw = localStorage.getItem("uav_ds_cfg");
      if (raw) return JSON.parse(raw);
    } catch {}
    return { url: "https://api.deepseek.com/chat/completions", model: "deepseek-chat", key: "" };
  }

  // DeepSeek 二次复检引擎（配置 Key 时直连 DeepSeek API，未配置时自动启用内置置信度与漏检风险复检）
  async function runDeepSeekReview({ recordCode, modelName, total, countsCn, maxConf, detections = [], altitude = 45, pitch = -45 }) {
    const breakdown = Object.entries(countsCn || {}).map(([k, v]) => `${k}×${v}`).join("、") || "无检出目标";
    const lowConfList = (detections || []).filter((d) => d.conf < 0.42);
    const highConfList = (detections || []).filter((d) => d.conf >= 0.55);

    const cfg = getDeepSeekConfig();
    if (cfg.key && cfg.url) {
      try {
        const prompt =
          `你是无人机工程巡检与桥梁/航测AI复检专家。请用简洁中文（200字以内，分3点）对本次 YOLO 检测结果给出漏检/误检复检意见与现场处置建议：\n` +
          `- 点位编号：${recordCode}\n- 使用模型：${modelName}\n- 拍摄参数：相对航高 ${altitude}m，云台俯仰 ${pitch}°\n` +
          `- 检出总数：${total}（${breakdown}），最高置信度 ${(maxConf * 100).toFixed(1)}%\n` +
          `- 低置信度临界框（0.25~0.42）：${lowConfList.length} 个；高置信度框（≥0.55）：${highConfList.length} 个。`;
        const resp = await ORIG_FETCH(cfg.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.key}` },
          body: JSON.stringify({
            model: cfg.model || "deepseek-chat",
            messages: [
              { role: "system", content: "你是专业无人机基础设施巡检与测绘复核工程师，语言务实客观。" },
              { role: "user", content: prompt },
            ],
            max_tokens: 450,
            temperature: 0.3,
          }),
        });
        if (resp.ok) {
          const j = await resp.json();
          const text = (j?.choices?.[0]?.message?.content || "").trim();
          if (text) return `【DeepSeek 实时复检意见（${cfg.model || "deepseek-chat"}）】\n${text}`;
        }
      } catch (err) {
        // 浏览器跨域或 Key 无效时平滑回退到内置复检
      }
    }

    const lines = ["【AI 二次复检评估（内置漏检/误检分析引擎，可在「传新图推理」弹窗配置 DeepSeek Key 启用实时大模型）】"];
    if (total === 0) {
      lines.push("1. 检出研判：当前模型置信度阈值下未检出显著病害/目标；若存在细微发丝裂缝或远距小目标，建议降低阈值至 0.15~0.20 或切换裂缝专项模型复扫。");
      lines.push("2. 漏检排查：重点人工核查阴影区、结构接缝及画面边缘畸变处是否存在遮挡漏检。");
      lines.push("3. 复核结论：建议结合原片放大快速抽检，无异常可直接归档为「正常」。");
    } else {
      lines.push(`1. 置信度核验：共检出 ${total} 处目标（${breakdown}），最高置信度 ${(maxConf * 100).toFixed(1)}%；其中高置信度目标 ${highConfList.length} 处，临界低置信度框 ${lowConfList.length} 处。`);
      lines.push(`2. 误检/漏检提示：${lowConfList.length > 0 ? `存在 ${lowConfList.length} 个置信度低于 42% 的临界框，请通过「卷帘对比」核对是否为水渍、预埋槽口或阴影误报；` : "目标置信度分布较集中，误报风险较低；"}同时注意检查密集目标重叠区及高空小目标漏检。`);
      lines.push(`3. 工程处置建议：${String(modelName).includes("病害") || String(modelName).includes("裂缝") ? "建议对高置信度疑似病害部位标记为「异常待处置」，复核后导出 Word 报告移交养护单位。" : "建议确认人车密度与通道通行状态，核验无误后归档。"}`);
    }
    return lines.join("\n");
  }

  function resolveMediaUrlForImg(relPath) {
    if (!relPath) return "";
    if (uploadedMediaMap.has(relPath)) return uploadedMediaMap.get(relPath);
    if (String(relPath).startsWith("data:") || String(relPath).startsWith("http") || String(relPath).startsWith("./")) {
      return relPath;
    }
    return `./media/${String(relPath).split("/").map(encodeURIComponent).join("/")}`;
  }

  async function buildSingleReportDocxBlob(rep, data) {
    const rec = (data.records || []).find((r) => r.record_code === rep.record_code) || {};
    const rawUrl = resolveMediaUrlForImg(rep.media_path || rec.media_path);
    const detUrl = resolveMediaUrlForImg(rep.detected_image_path);
    const images = [];
    if (rawUrl) images.push({ url: rawUrl, caption: `图 1：原始实拍影像 (${rep.file_name || rep.record_code})` });
    if (detUrl && detUrl !== rawUrl) {
      images.push({ url: detUrl, caption: `图 2：AI 目标检测标注结果图 (${rep.model_used || ""})` });
    }
    const countsTxt = Object.entries(rep.detection_summary?.counts_cn || {})
      .map(([k, v]) => `${k} × ${v}`)
      .join("；") || "未检出显著目标";
    const metaRows = [
      ["点位编号 / 文件名", `${rep.record_code}  /  ${rep.file_name || rec.file_name || "-"}`],
      ["所属项目 / 架次", rep.mission_name || rec.mission_name || "-"],
      ["无人机设备", rec.device_name || rec.model_name || "-"],
      ["拍摄时间", rec.capture_time || rep.created_at || "-"],
      ["WGS84 坐标", rec.longitude != null ? `经度 ${rec.longitude}，纬度 ${rec.latitude}` : "-"],
      ["相对航高 / 云台俯仰", `${rec.relative_altitude ?? "-"} m  /  ${rec.gimbal_pitch ?? "-"}°`],
      ["检测算法模型", rep.model_used || rep.model_id || "-"],
      ["检出结果汇总", `共 ${rep.detection_summary?.total ?? 0} 个目标（${countsTxt}）`],
      ["人工复核状态", `${rep.review_status || "待复核"}  （复核人：${rep.reviewer || "未指定"}）`],
    ];
    return window.BrowserDocxBuilder.buildDocxBlob({
      title: `无人机巡检目标检测与复核报告（${rep.record_code}）`,
      subtitle: `所属项目：${rep.mission_name || "湘潭市无人机巡检"}  |  报告编号：#${rep.id}`,
      metaRows,
      images,
      reportMarkdown: rep.report_markdown || "",
      reviewBlock: `复核状态：${rep.review_status || "待复核"}\n复核人：${rep.reviewer || "云端体验管理员"}\n处置与复核意见：${rep.review_note || "已完成影像与检测结果核验。"}`,
    });
  }

  async function buildMissionReportDocxBlob(filters, data, customTitle, customMd) {
    const rows = filterRecords(data.records, filters || {});
    const st = computeStats(rows);
    const codeSet = new Set(rows.map((r) => r.record_code));
    const reps = (data.reports || []).filter((r) => codeSet.has(r.record_code));
    const metaRows = [
      ["统计覆盖点位", `共 ${st.total} 条（正射 ${st.ortho_count} 张 / 倾斜 ${st.oblique_count} 张 / 视频 ${st.video_count} 段）`],
      ["航高分布范围", `${st.min_altitude} m ~ ${st.max_altitude} m（平均 ${st.avg_altitude} m）`],
      ["估算累计航程", `${st.track_length_km} km`],
      ["关联 AI 检测报告", `${reps.length} 份（其中异常待处置 ${reps.filter((r) => r.review_status === "异常待处置").length} 份）`],
    ];
    const images = [];
    for (const rp of reps.slice(0, 4)) {
      const u = resolveMediaUrlForImg(rp.detected_image_path || rp.media_path);
      if (u) images.push({ url: u, caption: `重点抽检：${rp.record_code}（${rp.model_used} · 检出 ${rp.detection_summary?.total ?? 0} 个 · ${rp.review_status}）` });
    }
    const defaultMd =
      `## 巡检总体概况\n- 本次汇总涵盖 ${st.total} 个有效航拍点位，累计估算航程 ${st.track_length_km} km。\n` +
      `## AI 检测与异常复核清单\n` +
      (reps.length
        ? reps.slice(0, 15).map((r) => `- ${r.record_code}（${r.model_used}）：检出 ${r.detection_summary?.total ?? 0} 个目标，状态【${r.review_status}】`).join("\n")
        : "- 当前范围内暂无已生成的 AI 检测报告。");
    return window.BrowserDocxBuilder.buildDocxBlob({
      title: customTitle || "湘潭市无人机巡检项目综合报告",
      subtitle: `覆盖点位 ${st.total} 条  |  估算航程 ${st.track_length_km} km`,
      metaRows,
      images,
      reportMarkdown: customMd || defaultMd,
    });
  }

  function rebuildMissionTrack(data, missionId) {
    const mis = (data.missions || []).find((m) => String(m.id) === String(missionId));
    if (!mis) return;
    const sub = (data.records || []).filter((r) => String(r.mission_id) === String(missionId));
    mis.record_count = sub.length;
    sub.sort((a, b) => String(a.capture_time || "").localeCompare(String(b.capture_time || "")));
    const idx = (data.tracks || []).findIndex((t) => String(t.mission_id) === String(missionId));
    const trk = {
      mission_id: mis.id,
      mission_name: mis.mission_name,
      points: sub.map((r) => [r.longitude, r.latitude, r.relative_altitude || 60]),
    };
    if (idx >= 0) data.tracks[idx] = trk;
    else if (sub.length) data.tracks.push(trk);
  }

  let dbPromise = null;
  let syncInFlight = null;
  let db = null;
  let aiCache = {};

  async function syncFromSupabase(force = false) {
    if (!db) return;
    if (!force && db._cloudSynced && Date.now() - (db._lastSyncAt || 0) < 4000) return;
    if (syncInFlight) return syncInFlight;
    syncInFlight = Promise.all([
      sbRest("uav_devices?select=*&order=id.asc"),
      sbRest("uav_missions?select=*&order=id.desc"),
      sbRest("uav_inspections?select=*&order=id.desc&limit=2000"),
      sbRest("uav_reports?select=*&order=id.desc&limit=1000"),
    ])
      .then(([devices, missions, records, reports]) => {
        hydrateCloudDb(db, devices, missions, records, reports);
      })
      .catch((err) => {
        console.warn("[CloudSync] Supabase sync failed, using cached/static snapshot:", err?.message || err);
        db._cloudSynced = false;
      })
      .finally(() => {
        syncInFlight = null;
      });
    return syncInFlight;
  }

  async function ensureDb(forceRefresh = false) {
    if (db) {
      if (forceRefresh) await syncFromSupabase(true);
      return db;
    }
    if (!dbPromise) {
      dbPromise = Promise.all([
        ORIG_FETCH("./cloud_data/db_snapshot.json").then((r) => {
          if (!r.ok) throw new Error("云端演示数据包加载失败");
          return r.json();
        }),
        ORIG_FETCH("./cloud_data/ai_cache.json")
          .then((r) => (r.ok ? r.json() : {}))
          .catch(() => ({})),
      ]).then(async ([data, cache]) => {
        db = data;
        aiCache = cache || {};
        db._nextReportId = Math.max(200, ...(db.reports || []).map((r) => Number(r.id) || 0)) + 1;
        await syncFromSupabase(true);
        return db;
      });
    }
    return dbPromise;
  }

  function jsonResp(data, message = "success", code = 200, status = 200) {
    return new Response(JSON.stringify({ code, message, data }), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  function haversineM(lon1, lat1, lon2, lat2) {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function pointInRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1];
      const xj = ring[j][0], yj = ring[j][1];
      const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi || 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function filterRecords(all, f = {}) {
    return (all || []).filter((r) => {
      if (f.start_time && String(r.capture_time || "") < String(f.start_time).replace("T", " ")) return false;
      if (f.end_time && String(r.capture_time || "") > String(f.end_time).replace("T", " ")) return false;
      if (f.min_alt !== undefined && f.min_alt !== null && f.min_alt !== "" && Number(r.relative_altitude) < Number(f.min_alt)) return false;
      if (f.max_alt !== undefined && f.max_alt !== null && f.max_alt !== "" && Number(r.relative_altitude) > Number(f.max_alt)) return false;
      if (f.data_type && f.data_type !== "all" && r.data_type !== f.data_type) return false;
      if (f.device_id && f.device_id !== "all" && String(r.device_id) !== String(f.device_id)) return false;
      if (f.mission_id && f.mission_id !== "all" && String(r.mission_id) !== String(f.mission_id)) return false;
      if (f.keyword) {
        const kw = String(f.keyword).trim().toLowerCase();
        const hay = `${r.record_code || ""} ${r.file_name || ""} ${r.inspector || ""} ${r.mission_name || ""} ${r.region_name || ""}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      if (Array.isArray(f.bbox) && f.bbox.length === 4) {
        const [minLon, minLat, maxLon, maxLat] = f.bbox.map(Number);
        if (r.longitude < minLon || r.longitude > maxLon || r.latitude < minLat || r.latitude > maxLat) return false;
      }
      if (Array.isArray(f.polygon) && f.polygon.length >= 3) {
        if (!pointInRing(Number(r.longitude), Number(r.latitude), f.polygon)) return false;
      }
      return true;
    });
  }

  function computeStats(rows) {
    const byTypeMap = {};
    const byDevMap = {};
    const minuteMap = {};
    const buckets = [
      { label: "0-30m", min: 0, max: 30, count: 0 },
      { label: "30-60m", min: 30, max: 60, count: 0 },
      { label: "60-90m", min: 60, max: 90, count: 0 },
      { label: "90-120m", min: 90, max: 120, count: 0 },
      { label: "120m+", min: 120, max: 99999, count: 0 },
    ];
    const typeLabel = { ortho_photo: "正射照片", oblique_photo: "倾斜摄影照片", video: "巡检视频" };
    let sumAlt = 0, minAlt = null, maxAlt = null;
    rows.forEach((r) => {
      const t = r.data_type || "ortho_photo";
      byTypeMap[t] = (byTypeMap[t] || 0) + 1;
      const dKey = String(r.device_id || 1);
      if (!byDevMap[dKey]) byDevMap[dKey] = { device_id: Number(r.device_id || 1), model_name: r.device_name || r.model_name || "无人机", count: 0 };
      byDevMap[dKey].count += 1;
      const alt = Number(r.relative_altitude || 0);
      sumAlt += alt;
      minAlt = minAlt === null ? alt : Math.min(minAlt, alt);
      maxAlt = maxAlt === null ? alt : Math.max(maxAlt, alt);
      const b = buckets.find((x) => alt >= x.min && alt < x.max);
      if (b) b.count += 1;
      const mm = String(r.capture_time || "").slice(0, 16);
      if (mm) minuteMap[mm] = (minuteMap[mm] || 0) + 1;
    });

    // 按项目估算总航程
    let trackLen = 0;
    const byMis = {};
    rows.forEach((r) => {
      const k = String(r.mission_id || 0);
      (byMis[k] = byMis[k] || []).push(r);
    });
    Object.values(byMis).forEach((arr) => {
      arr.sort((a, b) => String(a.capture_time || "").localeCompare(String(b.capture_time || "")));
      for (let i = 1; i < arr.length; i++) {
        const d = haversineM(arr[i - 1].longitude, arr[i - 1].latitude, arr[i].longitude, arr[i].latitude);
        if (d < 3000) trackLen += d;
      }
    });

    const summary = {
      total: rows.length,
      ortho_count: byTypeMap.ortho_photo || 0,
      oblique_count: byTypeMap.oblique_photo || 0,
      video_count: byTypeMap.video || 0,
      avg_altitude: rows.length ? Number((sumAlt / rows.length).toFixed(2)) : 0,
      min_altitude: minAlt ?? 0,
      max_altitude: maxAlt ?? 0,
      track_length_m: Math.round(trackLen),
      track_length_km: Number((trackLen / 1000).toFixed(2)),
    };
    return {
      summary,
      ...summary,
      by_type: Object.entries(byTypeMap).map(([k, v]) => ({ data_type: k, label: typeLabel[k] || k, count: v })),
      by_device: Object.values(byDevMap),
      altitude_bins: buckets.map((b) => ({ label: b.label, count: b.count, min_alt: b.min, max_alt: b.max })),
      by_minute: Object.entries(minuteMap)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([minute, count]) => ({ minute, count })),
    };
  }

  function answerChat(question, filters, data) {
    const q = String(question || "").trim();
    const rows = filterRecords(data.records, filters);
    const stats = computeStats(rows);
    const related = [];

    // 1. 查询具体点位编号（如 0051 / 0003）
    const numMatch = q.match(/(\d{3,4})/);
    if (numMatch) {
      const hit = rows.find((r) => String(r.record_code || "").includes(numMatch[1]) || String(r.file_name || "").includes(numMatch[1]));
      if (hit) {
        related.push(hit.record_code);
        return {
          answer_markdown:
            `### 点位检索结果：\`${hit.record_code}\`\n\n` +
            `- **所属项目**：${hit.mission_name || "-"}\n` +
            `- **采集设备**：${hit.device_name || hit.model_name || "-"}\n` +
            `- **拍摄时间**：${hit.capture_time}\n` +
            `- **WGS84 坐标**：经度 \`${hit.longitude}\`，纬度 \`${hit.latitude}\`\n` +
            `- **飞行高度 / 俯仰角**：相对航高 **${hit.relative_altitude} m**，云台俯仰 **${hit.gimbal_pitch}°**\n\n点击下方编号胶囊可直接飞跃定位该点位。`,
          related_codes: related,
        };
      }
    }

    // 2. 航高极值
    if (q.includes("最高") || q.includes("最低") || q.includes("航高极值")) {
      if (!rows.length) return { answer_markdown: "当前筛选范围内暂无点位数据。", related_codes: [] };
      const sorted = [...rows].sort((a, b) => Number(a.relative_altitude) - Number(b.relative_altitude));
      const lo = sorted[0], hi = sorted[sorted.length - 1];
      related.push(hi.record_code, lo.record_code);
      return {
        answer_markdown:
          `### 当前范围航高极值分析\n\n` +
          `- **最高航高**：\`${hi.record_code}\` — **${hi.relative_altitude} m**（${hi.mission_name || ""}）\n` +
          `- **最低航高**：\`${lo.record_code}\` — **${lo.relative_altitude} m**（${lo.mission_name || ""}）\n` +
          `- **平均航高**：**${stats.avg_altitude} m**`,
        related_codes: related,
      };
    }

    // 3. 项目对比
    if (q.includes("对比") || q.includes("各项目")) {
      const lines = (data.missions || []).map((m) => {
        const sub = data.records.filter((r) => String(r.mission_id) === String(m.id));
        const st = computeStats(sub);
        return `- **${m.mission_name}**：共 **${st.total}** 条（正射 ${st.ortho_count} / 倾斜 ${st.oblique_count}），平均航高 **${st.avg_altitude} m**，估算航程 **${(st.track_length_m / 1000).toFixed(2)} km**`;
      });
      return {
        answer_markdown: `### 各巡检项目多维横向对比\n\n${lines.join("\n")}\n\n> 湘潭大学片区以中高空正射/倾斜建图为主，湘潭一桥片区以低空近景桥体病害巡检为主。`,
        related_codes: rows.slice(0, 3).map((r) => r.record_code),
      };
    }

    // 4. 病害与检测 / 异常复核
    if (q.includes("病害") || q.includes("检测") || q.includes("复核") || q.includes("异常")) {
      const reps = data.reports || [];
      const abn = reps.filter((r) => r.review_status === "异常待处置");
      const lines = reps.slice(0, 6).map(
        (r) => `- \`${r.record_code}\`（${r.model_used}）— 状态：**${r.review_status}**，检出 **${r.detection_summary?.total ?? 0}** 个目标`
      );
      return {
        answer_markdown:
          `### AI 目标检测与人工复核台账汇总\n\n` +
          `- 累计检测报告：**${reps.length}** 份，其中**异常待处置 ${abn.length} 份**\n` +
          lines.join("\n"),
        related_codes: reps.slice(0, 4).map((r) => r.record_code),
      };
    }

    // 默认：巡检概况
    return {
      answer_markdown:
        `### 当前范围巡检数据概况（云端在线演示）\n\n` +
        `- **匹配记录总数**：**${stats.total}** 条（正射 ${stats.ortho_count} 张 / 倾斜 ${stats.oblique_count} 张 / 视频 ${stats.video_count} 段）\n` +
        `- **航高分布**：最低 **${stats.min_altitude} m** ~ 最高 **${stats.max_altitude} m**（均值 ${stats.avg_altitude} m）\n` +
        `- **估算累计航程**：**${(stats.track_length_m / 1000).toFixed(2)} km**\n` +
        `- **已归档 AI 报告**：**${(data.reports || []).length}** 份（支持点击下方编号定位并体验卷帘对比）`,
      related_codes: rows.slice(0, 4).map((r) => r.record_code),
    };
  }

  function currentUserFromHeaders(options) {
    const hdrs = new Headers(options?.headers || {});
    const auth = hdrs.get("Authorization") || "";
    const tok = auth.replace(/^Bearer\s+/i, "").trim() || sessionStorage.getItem("uav_token") || "";
    if (tok === DEMO_TOKEN_VIEWER) return { id: 2, username: "viewer", real_name: "云端浏览员", role: "viewer" };
    if (tok) return { id: 1, username: "admin", real_name: "云端体验管理员", role: "admin" };
    return null;
  }

  async function handleApi(urlStr, options = {}) {
    const u = new URL(urlStr, window.location.origin);
    const path = u.pathname;
    const method = (options.method || "GET").toUpperCase();
    const shouldFreshSync =
      (method === "GET" && (path === "/api/health" || path === "/api/missions" || path === "/api/devices" || path === "/api/reports" || path === "/api/missions/tracks")) ||
      (method === "POST" && path === "/api/inspections/search");
    const data = await ensureDb(false);
    if (shouldFreshSync) await syncFromSupabase(false);
    let body = {};
    if (options.body && typeof options.body === "string") {
      try { body = JSON.parse(options.body); } catch {}
    }

    // 认证与健康检查
    if (path === "/api/health") {
      return jsonResp({
        status: "ok",
        database: data._cloudSynced ? "Supabase 云端协同库 (多端实时同步)" : "云端离线快照模式",
        driver: data._cloudSynced ? "Supabase-Postgres" : "Cloud-Static",
        server: data._cloudSynced ? "Supabase-Cloud" : "Cloud-Demo",
        total_inspections: data.records.length,
        total_records: data.records.length,
        total_missions: data.missions.length,
      });
    }
    if (path === "/api/auth/login" && method === "POST") {
      const uname = String(body.username || "").trim();
      const pwd = String(body.password || "");
      sessionStorage.removeItem("uav_cloud_logged_out");
      if (uname === "viewer" && (pwd === "viewer123" || !pwd)) {
        return jsonResp({ token: DEMO_TOKEN_VIEWER, id: 2, username: "viewer", real_name: "云端浏览员", role: "viewer" }, "登录成功");
      }
      if (uname === "admin" && (pwd === "admin123" || !pwd)) {
        return jsonResp({ token: DEMO_TOKEN_ADMIN, id: 1, username: "admin", real_name: "云端体验管理员", role: "admin" }, "登录成功");
      }
      return jsonResp(null, "演示账号：admin / admin123 或 viewer / viewer123", 401, 401);
    }
    if (path === "/api/auth/logout") {
      sessionStorage.setItem("uav_cloud_logged_out", "1");
      return jsonResp({ logged_out: true }, "已退出登录");
    }
    if (path === "/api/auth/me") {
      const usr = currentUserFromHeaders(options);
      if (!usr) return jsonResp(null, "未登录", 401, 401);
      return jsonResp(usr);
    }

    // 基础目录与完整项目 / 设备 CRUD（持久化写入 Supabase 云端 Postgres）
    if (path === "/api/devices" && method === "GET") return jsonResp(data.devices);
    if (path === "/api/devices" && method === "POST") {
      const payload = {
        model_name: String(body.model_name || "自定义无人机").trim(),
        serial_number: String(body.serial_number || "").trim(),
        camera_sn: String(body.camera_sn || "").trim(),
        manufacturer: String(body.manufacturer || "大疆创新").trim(),
        sensor_info: String(body.sensor_info || "").trim(),
        marker_color: String(body.marker_color || "#0ea5e9").trim(),
        description: String(body.description || "").trim(),
      };
      const inserted = await sbRest("uav_devices", { method: "POST", body: payload, prefer: "return=representation" });
      const dev = { ...(Array.isArray(inserted) ? inserted[0] : payload), record_count: 0 };
      data.devices.push(dev);
      return jsonResp(dev, "设备添加成功并已同步至云端");
    }
    if (path.startsWith("/api/devices/") && method === "PUT") {
      const did = Number(path.slice("/api/devices/".length));
      const dev = data.devices.find((d) => Number(d.id) === did);
      if (!dev) return jsonResp(null, "未找到设备", 404, 404);
      const patch = {};
      for (const k of ["model_name", "serial_number", "camera_sn", "manufacturer", "sensor_info", "marker_color", "description"]) {
        if (body[k] !== undefined) patch[k] = String(body[k] ?? "").trim();
      }
      if (Object.keys(patch).length) {
        await sbRest(`uav_devices?id=eq.${did}`, { method: "PATCH", body: patch, prefer: "return=minimal" });
        Object.assign(dev, patch);
      }
      return jsonResp(dev, "设备更新成功并已同步至云端");
    }
    if (path.startsWith("/api/devices/") && method === "DELETE") {
      const did = Number(path.slice("/api/devices/".length));
      await sbRest(`uav_devices?id=eq.${did}`, { method: "DELETE", prefer: "return=minimal" });
      data.devices = data.devices.filter((d) => Number(d.id) !== did);
      return jsonResp({ deleted_id: did }, "设备已从云端删除");
    }
    if (path === "/api/missions" && method === "GET") return jsonResp(data.missions);
    if (path === "/api/missions" && method === "POST") {
      const mname = String(body.mission_name || "").trim();
      if (!mname) return jsonResp(null, "请填写巡检项目名称", 400, 400);
      const area = String(body.area_name || body.region_name || "湘潭市").trim();
      const payload = {
        mission_code: String(body.mission_code || `PROJ_${Date.now().toString().slice(-6)}`).trim(),
        mission_name: mname,
        area_name: area,
        region_name: area,
        device_id: body.device_id ? Number(body.device_id) : (data.devices[0]?.id || 1),
        inspector: String(body.inspector || "云端体验管理员").trim(),
        mission_date: String(body.mission_date || new Date().toISOString().slice(0, 10)).trim(),
        source_type: String(body.source_type || "manual").trim(),
        original_dir: area,
        description: String(body.description || "").trim(),
      };
      const inserted = await sbRest("uav_missions", { method: "POST", body: payload, prefer: "return=representation" });
      const mis = { ...(Array.isArray(inserted) ? inserted[0] : payload), record_count: 0 };
      data.missions.unshift(mis);
      return jsonResp(mis, `项目「${mname}」已创建并同步至云端，现在可点「+ 录入」上传航拍照片`);
    }
    if (path.startsWith("/api/missions/") && method === "PUT") {
      const mid = Number(path.slice("/api/missions/".length));
      const mis = data.missions.find((m) => Number(m.id) === mid);
      if (!mis) return jsonResp(null, "未找到项目", 404, 404);
      const patch = {};
      for (const k of ["mission_name", "area_name", "region_name", "inspector", "mission_date", "source_type", "description"]) {
        if (body[k] !== undefined) patch[k] = String(body[k] ?? "").trim();
      }
      if (body.device_id !== undefined) patch.device_id = body.device_id ? Number(body.device_id) : null;
      if (patch.area_name && !patch.region_name) patch.region_name = patch.area_name;
      if (patch.region_name && !patch.area_name) patch.area_name = patch.region_name;
      if (Object.keys(patch).length) {
        await sbRest(`uav_missions?id=eq.${mid}`, { method: "PATCH", body: patch, prefer: "return=minimal" });
        Object.assign(mis, patch);
      }
      return jsonResp(mis, "项目更新成功并已同步至云端");
    }
    if (path.startsWith("/api/missions/") && method === "DELETE") {
      const mid = Number(path.slice("/api/missions/".length));
      const cascade = u.searchParams.get("cascade") === "1";
      if (cascade) {
        await sbRest(`uav_inspections?mission_id=eq.${mid}`, { method: "DELETE", prefer: "return=minimal" });
      }
      await sbRest(`uav_missions?id=eq.${mid}`, { method: "DELETE", prefer: "return=minimal" });
      await syncFromSupabase(true);
      return jsonResp({ deleted_id: mid }, "项目已从云端删除");
    }
    if (path === "/api/missions/tracks" && method === "GET") {
      const mid = u.searchParams.get("mission_id");
      const trks = mid && mid !== "all" ? data.tracks.filter((t) => String(t.mission_id) === String(mid)) : data.tracks;
      return jsonResp(trks);
    }
    if (path === "/api/users" && method === "GET") return jsonResp(data.users);
    if (path === "/api/vision/status") {
      return jsonResp({ available: true, mode: "cloud_demo", active_models: data.vision_models.length, message: "云端演示视觉引擎就绪" });
    }
    if (path === "/api/vision/models") {
      return jsonResp((data.vision_models || []).map((m) => ({ ...m, weights_exists: true, available: true })));
    }
    if (path === "/api/vision/video/jobs" && method === "GET") return jsonResp([]);

    // 3D 模型与 3D Tiles
    if (path === "/api/models3d" && method === "GET") {
      (data.models3d?.models || []).forEach((m) => {
        if (!m.url && m.file_rel_path) m.url = `./${String(m.file_rel_path).replace(/^\/+/, "")}`;
      });
      return jsonResp(data.models3d);
    }
    if (path.startsWith("/api/models3d/") && method === "PUT") {
      const mid = decodeURIComponent(path.slice("/api/models3d/".length));
      if (body.set_active) data.models3d.active_model_id = mid;
      return jsonResp(data.models3d, "三维模型已切换");
    }
    if (path === "/api/tiles3d" && method === "GET") return jsonResp(data.tiles3d);
    if (path.startsWith("/api/tiles3d/") && method === "PUT") {
      const tid = decodeURIComponent(path.slice("/api/tiles3d/".length));
      if (body.set_active) data.tiles3d.active_tileset_id = tid;
      return jsonResp(data.tiles3d, "3D Tiles 数据源已切换");
    }
    if (path === "/api/tiles3d/register-url" && method === "POST") {
      const tid = "url_" + Date.now();
      data.tiles3d.tilesets.push({
        id: tid,
        name: body.name || "外部 3D Tiles",
        url: body.url,
        source_type: "remote",
        height_offset_m: Number(body.height_offset_m || 0),
        maximum_screen_space_error: 16,
      });
      data.tiles3d.active_tileset_id = tid;
      return jsonResp(data.tiles3d, "已临时挂载远程 3D Tiles");
    }

    // 多维时空检索 & 详情
    if (path === "/api/inspections/search" && method === "POST") {
      const matched = filterRecords(data.records, body);
      return jsonResp({ items: matched, total: matched.length, page: 1, page_size: matched.length || 50 });
    }
    if (path.startsWith("/api/inspections/by-code/") && method === "GET") {
      const code = decodeURIComponent(path.slice("/api/inspections/by-code/".length));
      const rec = data.records.find((r) => r.record_code === code);
      if (!rec) return jsonResp(null, "未找到点位", 404, 404);
      const reps = (data.reports || []).filter((rp) => rp.record_code === code);
      return jsonResp({ ...rec, ai_reports: reps, video_track: [] });
    }
    if (path === "/api/stats") {
      const matched = filterRecords(data.records, body);
      return jsonResp(computeStats(matched));
    }
    if (path === "/api/inspections/export-geojson" && method === "POST") {
      const matched = filterRecords(data.records, body);
      const gj = {
        type: "FeatureCollection",
        features: matched.map((r) => ({
          type: "Feature",
          geometry: { type: "Point", coordinates: [r.longitude, r.latitude, r.relative_altitude || 0] },
          properties: { record_code: r.record_code, file_name: r.file_name, data_type: r.data_type, capture_time: r.capture_time, mission_name: r.mission_name },
        })),
      };
      return new Response(JSON.stringify(gj, null, 2), {
        status: 200,
        headers: { "Content-Type": "application/geo+json; charset=utf-8" },
      });
    }

    // AI 检测分析（逐张真实 YOLO 预推理结果，确保每张图原图与检测结果图严格一一对应）
    if (path === "/api/ai/analyze" && method === "POST") {
      const code = String(body.record_code || "");
      const modelId = String(body.model_id || "visdrone");
      const rec = data.records.find((r) => r.record_code === code);
      if (!rec) return jsonResp(null, "未找到巡检点位", 404, 404);
      const modelMeta = data.vision_models.find((m) => m.id === modelId) || data.vision_models[0];
      let cached = aiCache[`${code}|${modelId}`];
      let detPath = cached?.detected_image_path || rec.media_path;
      let totalDet = Number(cached?.total ?? 0);
      let countsCn = cached?.counts_cn || {};
      let maxConf = Number(cached?.max_conf ?? 0);
      let inferNote = "";
      let liveDetections = [];

      // 若为用户新上传图片（不在预计算缓存中），自动调用浏览器端 ONNX Runtime Web 执行真实 YOLO 推理，并将标注图上传云端共享！
      if (!cached && window.BrowserOnnxYolo) {
        const srcUrl = resolveMediaUrlForImg(rec.media_path);
        const onnxRes = await window.BrowserOnnxYolo.infer(srcUrl, modelId, { conf: 0.25 });
        let detRel = `uploaded_det/${modelId}_${code}_${Date.now()}.jpg`;
        uploadedMediaMap.set(detRel, onnxRes.annotated_data_url);
        try {
          detRel = await uploadImageToSupabase(onnxRes.annotated_data_url, "detections", `${modelId}_${code}`);
        } catch (err) {
          console.warn("[CloudSync] 检测标注图上传云端失败，暂用本地缓存:", err?.message || err);
        }
        detPath = detRel;
        totalDet = onnxRes.total;
        countsCn = onnxRes.counts_cn;
        maxConf = onnxRes.max_conf;
        liveDetections = onnxRes.detections || [];
        inferNote = `（浏览器端 ONNX 真实实时推理，耗时 ${(onnxRes.elapsed_ms / 1000).toFixed(2)}s）`;
        aiCache[`${code}|${modelId}`] = {
          record_code: code,
          model_id: modelId,
          detected_image_path: detRel,
          total: totalDet,
          max_conf: maxConf,
          counts_cn: countsCn,
          detections: liveDetections,
        };
      } else if (cached?.detections) {
        liveDetections = cached.detections;
      }

      const analysisType = String(body.analysis_type || "report");
      const typeCnMap = { report: "巡检报告", missed_check: "漏检误检复核 (DeepSeek)", crowd: "人流评估", parking: "违停核查" };
      let deepseekSection = "";
      if (analysisType === "missed_check" || analysisType === "report") {
        const reviewText = await runDeepSeekReview({
          recordCode: code,
          modelName: modelMeta?.name || modelId,
          total: totalDet,
          countsCn,
          maxConf,
          detections: liveDetections,
          altitude: rec.relative_altitude,
          pitch: rec.gimbal_pitch,
        });
        deepseekSection = `\n\n### DeepSeek / 智能复检意见\n\n${reviewText}`;
      }

      const detSummary = { total: totalDet, counts_cn: countsCn };
      const breakdown =
        totalDet > 0
          ? Object.entries(countsCn)
              .map(([k, v]) => `${k} ${v}`)
              .join("、")
          : "未检出超过置信度阈值的显著目标";
      const isDefectModel = modelId === "concrete_defect" || modelId === "surface_crack";
      const reviewStatus = isDefectModel && totalDet > 0 ? "异常待处置" : totalDet > 0 ? "待复核" : "正常";
      const repPayload = {
        record_code: code,
        mission_id: rec.mission_id ? Number(rec.mission_id) : null,
        mission_name: rec.mission_name || "",
        file_name: rec.file_name || "",
        media_path: rec.media_path || "",
        analysis_type: analysisType,
        analysis_type_cn: typeCnMap[analysisType] || "巡检报告",
        model_used: modelMeta?.short_name || modelId,
        model_id: modelId,
        review_status: reviewStatus,
        reviewer: "",
        review_note: "",
        detected_image_path: detPath,
        detection_summary: detSummary,
        report_markdown:
          `### ${rec.record_code} 实拍影像目标检测分析报告${inferNote}\n\n` +
          `- **检测模型**：${modelMeta?.name || modelId}\n` +
          `- **检出目标总数**：**${totalDet}** 个（${breakdown}）\n` +
          (maxConf > 0 ? `- **最高置信度**：**${(maxConf * 100).toFixed(1)}%**\n` : "") +
          `- **点位坐标**：WGS84 (${rec.longitude}, ${rec.latitude})，相对航高 ${rec.relative_altitude} m\n` +
          `- **操作提示**：${
            totalDet > 0
              ? "已生成本张航片专属检测标注图并同步至云端，可切换「原图 / 检测结果图」、打开「卷帘对比」或点击「Word」导出含双图与复检意见的 .docx 报告。"
              : "本张航片在当前模型下未检出显著目标，可点击「Word」导出核验归档报告。"
          }` +
          deepseekSection,
        created_at: new Date().toISOString().replace("T", " ").slice(0, 19),
      };
      let savedRep = { id: data._nextReportId++, ...repPayload };
      try {
        const ins = await sbRest("uav_reports", { method: "POST", body: repPayload, prefer: "return=representation" });
        if (Array.isArray(ins) && ins[0]) savedRep = ins[0];
      } catch (err) {
        console.warn("[CloudSync] 报告写入云端失败:", err?.message || err);
      }
      data.reports.unshift(savedRep);
      return jsonResp(savedRep, "分析与复检完成并已同步至云端");
    }

    // 巡检报告中心 & 复核编辑
    if (path === "/api/reports" && method === "GET") {
      let reps = [...(data.reports || [])];
      const mid = u.searchParams.get("mission_id");
      const st = u.searchParams.get("review_status");
      const kw = (u.searchParams.get("keyword") || "").trim().toLowerCase();
      if (mid && mid !== "all") reps = reps.filter((r) => String(r.mission_id) === String(mid));
      if (st && st !== "all") reps = reps.filter((r) => r.review_status === st);
      if (kw) reps = reps.filter((r) => `${r.record_code} ${r.mission_name} ${r.report_markdown}`.toLowerCase().includes(kw));
      return jsonResp({
        items: reps,
        summary: {
          total: reps.length,
          pending: reps.filter((r) => r.review_status === "待复核").length,
          abnormal: reps.filter((r) => r.review_status === "异常待处置").length,
          archived: reps.filter((r) => r.review_status === "已复核归档" || r.review_status === "正常").length,
        },
      });
    }
    if (path.startsWith("/api/ai/reports/") && method === "PUT") {
      const rid = Number(path.slice("/api/ai/reports/".length));
      const rep = (data.reports || []).find((r) => Number(r.id) === rid);
      if (!rep) return jsonResp(null, "未找到报告", 404, 404);
      const patch = { reviewer: body.reviewer || "云端体验管理员" };
      if (body.review_status) patch.review_status = body.review_status;
      if (body.review_note !== undefined) patch.review_note = body.review_note;
      if (body.report_markdown !== undefined) patch.report_markdown = body.report_markdown;
      await sbRest(`uav_reports?id=eq.${rid}`, { method: "PATCH", body: patch, prefer: "return=minimal" });
      Object.assign(rep, patch);
      return jsonResp(rep, "复核修改已保存并同步至云端");
    }
    if (path.startsWith("/api/ai/reports/") && method === "DELETE") {
      const rid = Number(path.slice("/api/ai/reports/".length));
      await sbRest(`uav_reports?id=eq.${rid}`, { method: "DELETE", prefer: "return=minimal" });
      data.reports = (data.reports || []).filter((r) => Number(r.id) !== rid);
      return jsonResp({ deleted_id: rid }, "报告已从云端删除");
    }
    if (path === "/api/reports/mission/docx" && method === "POST") {
      const blob = await buildMissionReportDocxBlob(body.filters || {}, data, body.title, body.report_markdown);
      return new Response(blob, {
        status: 200,
        headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      });
    }
    if (path === "/api/reports/mission/preview" && method === "POST") {
      const rows = filterRecords(data.records, body.filters || body);
      const st = computeStats(rows);
      return jsonResp({
        title: "湘潭市无人机综合巡检报告（云端演示）",
        summary: st,
        report_markdown:
          `## 湘潭市无人机综合巡检报告\n\n` +
          `- **覆盖点位**：${st.total} 条（正射 ${st.ortho_count} / 倾斜 ${st.oblique_count}）\n` +
          `- **估算航程**：${(st.track_length_m / 1000).toFixed(2)} km，平均航高 ${st.avg_altitude} m\n` +
          `- **关联 AI 报告**：${(data.reports || []).length} 份`,
      });
    }
    if (path === "/api/ai/chat" && method === "POST") {
      return jsonResp(answerChat(body.question, body.filters || {}, data));
    }

    // 支持「+ 录入」弹窗在云端浏览器内自动解析大疆 XMP 航测元数据并添加新照片，随后可直接触发实时 ONNX 推理
    if (path === "/api/media/inspect" && method === "POST") {
      const fd = options.body instanceof FormData ? options.body : null;
      const f = fd ? fd.get("file") : null;
      const meta = await parseDjiXmpFromFile(f);
      if (meta.camera_model) {
        const cm = meta.camera_model.toLowerCase();
        const dev = (data.devices || []).find((d) => String(d.model_name || "").toLowerCase().includes(cm) || (cm.includes("fc6310") && String(d.model_name).includes("4 RTK")) || (cm.includes("m3e") && String(d.model_name).includes("M3E")));
        if (dev) {
          meta.suggested_device_id = dev.id;
          meta.suggested_device_name = dev.model_name;
        }
      }
      return jsonResp(meta);
    }
    if (path === "/api/inspections" && method === "POST") {
      const fd = options.body instanceof FormData ? options.body : null;
      const file = fd ? fd.get("file") : null;
      const xmpMeta = file && typeof file === "object" && file.size ? await parseDjiXmpFromFile(file) : {};
      const code = String((fd ? fd.get("record_code") : body.record_code) || `CLOUD_${Date.now().toString().slice(-6)}_${Math.random().toString(36).slice(2, 5).toUpperCase()}`).trim();
      const rawMid = fd ? fd.get("mission_id") : body.mission_id;
      const midVal = rawMid !== null && rawMid !== undefined && rawMid !== "" ? Number(rawMid) : (data.missions[0]?.id || 1);
      const misObj = data.missions.find((m) => Number(m.id) === midVal);
      const devId = Number((fd ? fd.get("device_id") : body.device_id) || xmpMeta.suggested_device_id || data.devices[0]?.id || 1);
      const devObj = data.devices.find((d) => Number(d.id) === devId);
      const getVal = (k, def) => {
        const v = fd ? fd.get(k) : body[k];
        return v !== null && v !== undefined && String(v).trim() !== "" ? v : def;
      };
      const lonVal = getVal("longitude", xmpMeta.longitude);
      const latVal = getVal("latitude", xmpMeta.latitude);
      if (lonVal === null || lonVal === undefined || latVal === null || latVal === undefined || !Number.isFinite(Number(lonVal)) || !Number.isFinite(Number(latVal))) {
        return jsonResp(null, "未从照片中读取到有效 GPS 经纬度，请在该弹窗中手动填写真实经度与纬度后再提交", 400, 400);
      }

      let mediaRel = "photos/BRIDGE_0824_0003.jpg";
      let fname = "upload.jpg";
      if (file && typeof file === "object" && file.size) {
        fname = file.name || "upload.jpg";
        // 上传原始照片至 Supabase Storage，让所有电脑/手机立即可见
        mediaRel = await uploadImageToSupabase(file, "uploads", code);
      }

      const dbRow = {
        record_code: code,
        mission_id: midVal,
        device_id: devId,
        data_type: String(getVal("data_type", xmpMeta.data_type || "oblique_photo")),
        file_name: fname,
        capture_time: String(getVal("capture_time", xmpMeta.capture_time || new Date().toISOString().replace("T", " ").slice(0, 19))).replace("T", " "),
        longitude: Number(lonVal),
        latitude: Number(latVal),
        relative_altitude: Number(getVal("relative_altitude", xmpMeta.relative_altitude ?? 45.0)),
        absolute_altitude: Number(getVal("absolute_altitude", xmpMeta.absolute_altitude ?? 85.0)),
        gimbal_pitch: Number(getVal("gimbal_pitch", xmpMeta.gimbal_pitch ?? -45.0)),
        gimbal_yaw: Number(getVal("gimbal_yaw", xmpMeta.gimbal_yaw ?? 0)),
        gimbal_roll: 0,
        rtk_flag: Number(getVal("rtk_flag", xmpMeta.rtk_flag ?? 50)),
        duration_sec: 0,
        track_length_m: 0,
        inspector: String(getVal("inspector", "云端体验用户")),
        media_path: mediaRel,
        source_type: "manual",
      };
      const inserted = await sbRest("uav_inspections", { method: "POST", body: dbRow, prefer: "return=representation" });
      const saved = Array.isArray(inserted) && inserted[0] ? inserted[0] : dbRow;
      const newRec = {
        ...saved,
        device_name: devObj?.model_name || "上传影像设备",
        device_model: devObj?.model_name || "上传影像设备",
        marker_color: devObj?.marker_color || "#2563eb",
        mission_name: misObj?.mission_name || "云端新建项目",
        area_name: misObj?.area_name || misObj?.region_name || "",
      };
      data.records.unshift(newRec);
      rebuildMissionTrack(data, midVal);
      return jsonResp(newRec, "录入成功并已同步至云端！所有电脑和手机刷新后均可查看与分析");
    }

    if (method === "DELETE" && path.startsWith("/api/inspections/")) {
      const code = decodeURIComponent(path.slice("/api/inspections/".length));
      await sbRest(`uav_inspections?record_code=eq.${encodeURIComponent(code)}`, { method: "DELETE", prefer: "return=minimal" });
      const old = data.records.find((r) => r.record_code === code);
      data.records = data.records.filter((r) => r.record_code !== code);
      if (old?.mission_id != null) rebuildMissionTrack(data, old.mission_id);
      return jsonResp({ deleted_code: code }, "点位已从云端删除");
    }
    if (method === "POST" && path === "/api/inspections/batch-update") {
      const codes = (body.record_codes || []).map(String);
      const upd = body.updates || {};
      const patch = {};
      for (const k of ["mission_id", "device_id", "data_type", "inspector", "relative_altitude", "gimbal_pitch"]) {
        if (upd[k] !== undefined && upd[k] !== "") patch[k] = upd[k];
      }
      if (codes.length && Object.keys(patch).length) {
        const inExpr = `(${codes.map((c) => `"${c.replace(/"/g, "")}"`).join(",")})`;
        await sbRest(`uav_inspections?record_code=in.${encodeURIComponent(inExpr)}`, { method: "PATCH", body: patch, prefer: "return=minimal" });
        await syncFromSupabase(true);
      }
      return jsonResp({ updated_count: codes.length }, `批量修改完成并同步云端（${codes.length} 条）`);
    }
    if (method === "POST" && path === "/api/inspections/batch-delete") {
      const codes = (body.record_codes || []).map(String);
      if (codes.length) {
        const inExpr = `(${codes.map((c) => `"${c.replace(/"/g, "")}"`).join(",")})`;
        await sbRest(`uav_inspections?record_code=in.${encodeURIComponent(inExpr)}`, { method: "DELETE", prefer: "return=minimal" });
        await syncFromSupabase(true);
      }
      return jsonResp({ deleted_count: codes.length }, `批量删除完成并已同步云端`);
    }

    if (method === "PUT" && path.startsWith("/api/inspections/")) {
      const code = decodeURIComponent(path.slice("/api/inspections/".length));
      const rec = data.records.find((r) => r.record_code === code);
      const patch = {};
      for (const k of ["mission_id", "device_id", "data_type", "capture_time", "longitude", "latitude", "relative_altitude", "absolute_altitude", "gimbal_pitch", "gimbal_yaw", "inspector"]) {
        if (body[k] !== undefined) patch[k] = body[k];
      }
      if (Object.keys(patch).length) {
        await sbRest(`uav_inspections?record_code=eq.${encodeURIComponent(code)}`, { method: "PATCH", body: patch, prefer: "return=minimal" });
        if (rec) Object.assign(rec, patch);
        await syncFromSupabase(true);
      }
      return jsonResp(rec || {}, "修改已保存并同步至云端");
    }
    return jsonResp(null, "当前为云端浏览器模式，后台大视频转码请在本地部署版中使用", 400, 400);
  }

  // 拦截页面中对 uploaded/ 与 uploaded_det/ 虚拟图片路径的 <img> 加载，自动映射到内存 DataURL
  const origImgSrcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  if (origImgSrcDesc && origImgSrcDesc.set) {
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      configurable: true,
      get() {
        return origImgSrcDesc.get.call(this);
      },
      set(val) {
        const s = String(val || "");
        const m = s.match(/(?:\.?\/)?media\/(uploaded(?:_det)?\/[^?#]+)/);
        if (m) {
          const rel = decodeURIComponent(m[1]);
          const mapped = uploadedMediaMap.get(rel);
          if (mapped) {
            return origImgSrcDesc.set.call(this, mapped);
          }
        }
        return origImgSrcDesc.set.call(this, val);
      },
    });
  }

  window.fetch = function patchedFetch(input, init) {
    const urlStr = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    const parsed = new URL(urlStr, window.location.origin);
    if (parsed.pathname.startsWith("/api/")) {
      return handleApi(urlStr, init);
    }
    return ORIG_FETCH(input, init);
  };

  // 移动端底部导航栏联动逻辑
  window.addEventListener("DOMContentLoaded", () => {
    const nav = document.getElementById("mobileBottomNav");
    if (!nav) return;
    const setMobilePane = (pane) => {
      document.body.dataset.mobilePane = pane;
      nav.querySelectorAll(".mnav-btn").forEach((b) => b.classList.toggle("active", b.dataset.mpane === pane));
      if (pane === "live") {
        openLiveInferModal();
        return;
      } else if (pane === "stats") {
        document.getElementById("btnOpenStats")?.click();
      } else if (pane === "chat") {
        document.getElementById("aiChatDrawer")?.classList.remove("hidden");
      } else {
        document.getElementById("statsModal")?.classList.add("hidden");
        document.getElementById("aiChatDrawer")?.classList.add("hidden");
        setTimeout(() => window.dispatchEvent(new Event("resize")), 120);
      }
    };
    document.body.dataset.mobilePane = "map";
    nav.querySelectorAll(".mnav-btn").forEach((btn) => {
      btn.addEventListener("click", () => setMobilePane(btn.dataset.mpane));
    });
    // 手机端在列表中点选某条记录时自动切回地图/详情查看
    document.getElementById("recordList")?.addEventListener("click", (ev) => {
      if (window.innerWidth <= 900 && ev.target.closest(".record-item, .record-card")) {
        setMobilePane("detail");
      }
    });

    // ---------------- 「📷 上传新图实时推理」快捷弹窗绑定 ----------------
    const liModal = document.getElementById("liveInferModal");
    const liFile = document.getElementById("liFileInput");
    const liModel = document.getElementById("liModelSelect");
    const liConf = document.getElementById("liConfSlider");
    const liConfVal = document.getElementById("liConfVal");
    const liStatus = document.getElementById("liStatusBar");
    const liResArea = document.getElementById("liResultArea");
    const liChips = document.getElementById("liChips");
    const liImg = document.getElementById("liPreviewImg");
    const liReviewBox = document.getElementById("liReviewBox");
    let liState = { rawDataUrl: "", detDataUrl: "", showDet: true, fileName: "", lastRes: null, lastReview: "", meta: null };

    // 拦截全局单点 Word 报告下载链接 (<a href="/api/ai/reports/{id}/docx">)，在浏览器端生成真实 .docx 下载！
    document.addEventListener("click", async (ev) => {
      const a = ev.target.closest?.('a[href*="/api/ai/reports/"][href*="/docx"]');
      if (!a) return;
      ev.preventDefault();
      ev.stopPropagation();
      const m = String(a.getAttribute("href") || "").match(/\/api\/ai\/reports\/(\d+)\/docx/);
      if (!m) return;
      const rid = Number(m[1]);
      try {
        const data = await ensureDb();
        const rep = (data.reports || []).find((r) => Number(r.id) === rid);
        if (!rep) return;
        const blob = await buildSingleReportDocxBlob(rep, data);
        window.BrowserDocxBuilder.triggerDownload(blob, `巡检报告_${rep.record_code || rid}_${rid}.docx`);
      } catch (err) {
        alert("导出 Word 报告失败：" + (err?.message || err));
      }
    }, true);

    // DeepSeek API 配置读取与保存（可选）
    const dsCfgInit = getDeepSeekConfig();
    if (document.getElementById("dsApiUrl")) document.getElementById("dsApiUrl").value = dsCfgInit.url || "https://api.deepseek.com/chat/completions";
    if (document.getElementById("dsModel")) document.getElementById("dsModel").value = dsCfgInit.model || "deepseek-chat";
    if (document.getElementById("dsApiKey")) document.getElementById("dsApiKey").value = dsCfgInit.key || "";
    document.getElementById("btnSaveDsCfg")?.addEventListener("click", () => {
      const cfg = {
        url: document.getElementById("dsApiUrl")?.value.trim() || "https://api.deepseek.com/chat/completions",
        model: document.getElementById("dsModel")?.value.trim() || "deepseek-chat",
        key: document.getElementById("dsApiKey")?.value.trim() || "",
      };
      localStorage.setItem("uav_ds_cfg", JSON.stringify(cfg));
      const st = document.getElementById("dsCfgStatus");
      if (st) st.textContent = cfg.key ? "已保存，将在复检时直连 DeepSeek API" : "已清空 Key，将使用内置智能复检";
    });

    function openLiveInferModal() {
      liModal?.classList.remove("hidden");
    }

    document.getElementById("btnOpenLiveInfer")?.addEventListener("click", openLiveInferModal);
    document.getElementById("btnCloseLiveInfer")?.addEventListener("click", () => liModal?.classList.add("hidden"));
    liConf?.addEventListener("input", () => {
      if (liConfVal) liConfVal.textContent = Number(liConf.value).toFixed(2);
    });

    document.getElementById("btnRunLiveInfer")?.addEventListener("click", async () => {
      const file = liFile?.files?.[0];
      if (!file) {
        if (liStatus) liStatus.textContent = "请先点击「选择文件」从手机相册或电脑选取一张图片。";
        return;
      }
      const btn = document.getElementById("btnRunLiveInfer");
      if (btn) btn.disabled = true;
      try {
        const rawUrl = await readFileAsDataUrl(file);
        liState.rawDataUrl = rawUrl;
        liState.fileName = file.name || "upload.jpg";
        liState.meta = await parseDjiXmpFromFile(file);
        const modelId = liModel?.value || "concrete_defect";
        const conf = Number(liConf?.value || 0.25);

        const res = await window.BrowserOnnxYolo.infer(rawUrl, modelId, {
          conf,
          onStatus: (msg) => {
            if (liStatus) liStatus.textContent = msg;
          },
        });
        liState.detDataUrl = res.annotated_data_url;
        liState.showDet = true;
        liState.lastRes = res;

        const breakdown = Object.entries(res.counts_cn || {})
          .map(([k, v]) => `<span class="detect-chip">${k}: ${v}</span>`)
          .join("");
        if (liChips) {
          liChips.innerHTML =
            `<span class="detect-chip" style="background:#0f766e;color:#fff;">检出总计: ${res.total}</span>` +
            `<span class="detect-chip">耗时: ${(res.elapsed_ms / 1000).toFixed(2)}s</span>` +
            (breakdown || `<span class="detect-chip">未检出超过阈值目标</span>`);
        }
        if (liImg) liImg.src = res.annotated_data_url;
        if (liStatus) {
          liStatus.textContent = `YOLO 推理完成，正在执行 DeepSeek / 智能复检评估...`;
        }
        const reviewText = await runDeepSeekReview({
          recordCode: liState.fileName,
          modelName: res.model_name,
          total: res.total,
          countsCn: res.counts_cn,
          maxConf: res.max_conf,
          detections: res.detections,
        });
        liState.lastReview = reviewText;
        if (liReviewBox) liReviewBox.textContent = reviewText;
        liResArea?.classList.remove("hidden");
        if (liStatus) {
          liStatus.textContent = `推理与复检完成（${res.model_short} · ${res.image_width}×${res.image_height} · 耗时 ${(res.elapsed_ms / 1000).toFixed(2)}s · 检出 ${res.total} 个目标）`;
        }
      } catch (err) {
        if (liStatus) liStatus.textContent = `推理失败：${err?.message || err}`;
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById("btnLiToggleView")?.addEventListener("click", () => {
      if (!liState.rawDataUrl || !liState.detDataUrl || !liImg) return;
      liState.showDet = !liState.showDet;
      liImg.src = liState.showDet ? liState.detDataUrl : liState.rawDataUrl;
    });

    document.getElementById("btnLiDownload")?.addEventListener("click", () => {
      if (!liState.detDataUrl) return;
      const a = document.createElement("a");
      a.href = liState.detDataUrl;
      a.download = `det_${liState.fileName || "result.jpg"}`;
      a.click();
    });

    document.getElementById("btnLiExportWord")?.addEventListener("click", async () => {
      if (!liState.lastRes || !window.BrowserDocxBuilder) return;
      const res = liState.lastRes;
      const countsTxt = Object.entries(res.counts_cn || {}).map(([k, v]) => `${k} × ${v}`).join("；") || "未检出显著目标";
      const blob = await window.BrowserDocxBuilder.buildDocxBlob({
        title: `无人机影像实时检测与复检报告（${liState.fileName}）`,
        subtitle: `检测模型：${res.model_name}  |  检出目标：${res.total} 个`,
        metaRows: [
          ["上传影像名称", liState.fileName],
          ["影像分辨率", `${res.image_width} × ${res.image_height}`],
          ["检测模型", res.model_name],
          ["检出总数与明细", `共 ${res.total} 个（${countsTxt}）`],
          ["最高置信度 / 耗时", `${(res.max_conf * 100).toFixed(1)}%  /  ${(res.elapsed_ms / 1000).toFixed(2)}s`],
        ],
        images: [
          { url: liState.rawDataUrl, caption: `图 1：原始上传影像 (${liState.fileName})` },
          { url: liState.detDataUrl, caption: `图 2：浏览器端 ONNX 真实 YOLO 检测结果图` },
        ],
        reportMarkdown: liState.lastReview || "",
      });
      window.BrowserDocxBuilder.triggerDownload(blob, `实时巡检复核报告_${liState.fileName.replace(/\.[^.]+$/, "")}.docx`);
    });

    document.getElementById("btnLiAddToMap")?.addEventListener("click", async () => {
      if (!liState.rawDataUrl || !liState.lastRes) return;
      const addBtn = document.getElementById("btnLiAddToMap");
      const data = await ensureDb();
      const res = liState.lastRes;
      const meta = liState.meta || {};
      let lon = meta.has_gps && Number.isFinite(Number(meta.longitude)) ? Number(meta.longitude) : null;
      let lat = meta.has_gps && Number.isFinite(Number(meta.latitude)) ? Number(meta.latitude) : null;
      if (lon === null || lat === null) {
        const manual = window.prompt("当前图片不含 GPS 经纬度信息，请输入真实 WGS84 坐标（格式：经度,纬度，如 112.9045,27.8561）：", "");
        if (!manual) return;
        const parts = manual.split(/[,，\s]+/).map(Number);
        if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
          alert("经纬度格式无效，请重新输入（例如 112.9045,27.8561）");
          return;
        }
        lon = Number(parts[0].toFixed(8));
        lat = Number(parts[1].toFixed(8));
      }
      if (addBtn) addBtn.disabled = true;
      if (liStatus) liStatus.textContent = "正在将原图与检测标注图上传至云端数据库，同步给所有设备…";
      try {
        const code = `LIVE_${Date.now().toString().slice(-6)}_${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
        const rawUrlCloud = await uploadImageToSupabase(liState.rawDataUrl, "uploads", code);
        const detUrlCloud = await uploadImageToSupabase(liState.detDataUrl, "detections", `${res.model_id}_${code}`);
        aiCache[`${code}|${res.model_id}`] = {
          record_code: code,
          model_id: res.model_id,
          detected_image_path: detUrlCloud,
          total: res.total,
          max_conf: res.max_conf,
          counts_cn: res.counts_cn,
        };
        const curFilterMid = document.getElementById("fMissionId")?.value;
        const targetMid = curFilterMid && curFilterMid !== "all" ? Number(curFilterMid) : (data.missions[0]?.id || 1);
        const targetMission = data.missions.find((m) => Number(m.id) === targetMid) || data.missions[0];
        const capTime = meta.capture_time || new Date().toISOString().replace("T", " ").slice(0, 19);
        const recRow = {
          record_code: code,
          mission_id: targetMission?.id || 1,
          device_id: meta.suggested_device_id || data.devices[0]?.id || 1,
          data_type: meta.data_type || "oblique_photo",
          file_name: liState.fileName,
          capture_time: capTime,
          longitude: lon,
          latitude: lat,
          relative_altitude: Number(meta.relative_altitude ?? 42.0),
          absolute_altitude: Number(meta.absolute_altitude ?? 82.0),
          gimbal_pitch: Number(meta.gimbal_pitch ?? -45.0),
          gimbal_yaw: Number(meta.gimbal_yaw ?? 0),
          gimbal_roll: 0,
          rtk_flag: Number(meta.rtk_flag ?? 50),
          duration_sec: 0,
          track_length_m: 0,
          inspector: "云端体验用户",
          media_path: rawUrlCloud,
          source_type: "manual",
        };
        await sbRest("uav_inspections", { method: "POST", body: recRow, prefer: "return=representation" });
        const repRow = {
          record_code: code,
          mission_id: recRow.mission_id,
          mission_name: targetMission?.mission_name || "云端实时推理",
          file_name: recRow.file_name,
          media_path: rawUrlCloud,
          analysis_type: "report",
          analysis_type_cn: "巡检报告",
          model_used: res.model_short,
          model_id: res.model_id,
          review_status: res.total > 0 ? "待复核" : "正常",
          reviewer: "",
          review_note: "",
          detected_image_path: detUrlCloud,
          detection_summary: { total: res.total, counts_cn: res.counts_cn },
          report_markdown: liState.lastReview || `### ${code} 浏览器端实时 YOLO 推理报告\n\n- **模型**：${res.model_name}\n- **检出数**：${res.total}（耗时 ${(res.elapsed_ms / 1000).toFixed(2)}s）`,
          created_at: capTime,
        };
        await sbRest("uav_reports", { method: "POST", body: repRow, prefer: "return=representation" });
        await syncFromSupabase(true);
        liModal?.classList.add("hidden");
        document.getElementById("btnSearch")?.click();
        setTimeout(() => {
          const firstCard = document.querySelector("#recordList .record-item, #recordList .record-card");
          firstCard?.click();
        }, 450);
        if (liStatus) liStatus.textContent = `已将点位 ${code}（${lon.toFixed(6)}, ${lat.toFixed(6)}）同步至云端并加入地图！`;
      } catch (err) {
        if (liStatus) liStatus.textContent = `同步云端失败：${err?.message || err}`;
        alert(`加入地图并同步云端失败：${err?.message || err}`);
      } finally {
        if (addBtn) addBtn.disabled = false;
      }
    });

    // 切回浏览器标签页时自动静默同步云端最新数据
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        syncFromSupabase(false).catch(() => {});
      }
    });
  });
})();
