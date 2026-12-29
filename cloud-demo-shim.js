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

  let dbPromise = null;
  let db = null;
  let aiCache = {};

  async function ensureDb() {
    if (db) return db;
    if (!dbPromise) {
      dbPromise = Promise.all([
        ORIG_FETCH("./cloud_data/db_snapshot.json").then((r) => {
          if (!r.ok) throw new Error("云端演示数据包加载失败");
          return r.json();
        }),
        ORIG_FETCH("./cloud_data/ai_cache.json")
          .then((r) => (r.ok ? r.json() : {}))
          .catch(() => ({})),
      ]).then(([data, cache]) => {
        db = data;
        aiCache = cache || {};
        db._nextReportId = Math.max(200, ...(db.reports || []).map((r) => Number(r.id) || 0)) + 1;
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
    const data = await ensureDb();
    const u = new URL(urlStr, window.location.origin);
    const path = u.pathname;
    const method = (options.method || "GET").toUpperCase();
    let body = {};
    if (options.body && typeof options.body === "string") {
      try { body = JSON.parse(options.body); } catch {}
    }

    // 认证与健康检查
    if (path === "/api/health") {
      return jsonResp({
        status: "ok",
        database: "云端在线演示库 (湘潭实测)",
        driver: "Cloud-Static",
        server: "Cloud-Demo",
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

    // 基础目录
    if (path === "/api/devices" && method === "GET") return jsonResp(data.devices);
    if (path === "/api/missions" && method === "GET") return jsonResp(data.missions);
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
      const cached = aiCache[`${code}|${modelId}`];
      const detPath = cached?.detected_image_path || rec.media_path;
      const totalDet = Number(cached?.total ?? 0);
      const countsCn = cached?.counts_cn || {};
      const maxConf = Number(cached?.max_conf ?? 0);
      const detSummary = { total: totalDet, counts_cn: countsCn };
      const breakdown =
        totalDet > 0
          ? Object.entries(countsCn)
              .map(([k, v]) => `${k} ${v}`)
              .join("、")
          : "未检出超过置信度阈值的显著目标";
      const isDefectModel = modelId === "concrete_defect" || modelId === "surface_crack";
      const reviewStatus = isDefectModel && totalDet > 0 ? "异常待处置" : totalDet > 0 ? "待复核" : "正常";
      const rep = {
        id: data._nextReportId++,
        record_code: code,
        mission_id: rec.mission_id,
        mission_name: rec.mission_name,
        file_name: rec.file_name,
        media_path: rec.media_path,
        analysis_type: body.analysis_type || "report",
        analysis_type_cn: "巡检报告",
        model_used: modelMeta?.short_name || modelId,
        model_id: modelId,
        review_status: reviewStatus,
        reviewer: "",
        review_note: "",
        detected_image_path: detPath,
        detection_summary: detSummary,
        report_markdown:
          `### ${rec.record_code} 实拍影像目标检测分析报告\n\n` +
          `- **检测模型**：${modelMeta?.name || modelId}\n` +
          `- **检出目标总数**：**${totalDet}** 个（${breakdown}）\n` +
          (maxConf > 0 ? `- **最高置信度**：**${(maxConf * 100).toFixed(1)}%**\n` : "") +
          `- **点位坐标**：WGS84 (${rec.longitude}, ${rec.latitude})，相对航高 ${rec.relative_altitude} m\n` +
          `- **复核说明**：${
            totalDet > 0
              ? "已生成本张航片专属检测标注图，可切换「原图 / 检测结果图」或打开「卷帘对比」逐框复核。"
              : "本张航片在当前模型下未检出显著目标，检测视图展示原片以供核验。"
          }`,
        created_at: new Date().toISOString().replace("T", " ").slice(0, 19),
      };
      data.reports.unshift(rep);
      return jsonResp(rep, "分析完成");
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
      if (body.review_status) rep.review_status = body.review_status;
      if (body.review_note !== undefined) rep.review_note = body.review_note;
      if (body.report_markdown !== undefined) rep.report_markdown = body.report_markdown;
      rep.reviewer = body.reviewer || "云端体验管理员";
      return jsonResp(rep, "云端复核修改已生效（当前浏览器会话有效）");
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

    // 演示写操作提示（云端只读安全沙盒）
    if (method === "PUT" && path.startsWith("/api/inspections/")) {
      const code = decodeURIComponent(path.slice("/api/inspections/".length));
      const rec = data.records.find((r) => r.record_code === code);
      if (rec) Object.assign(rec, body);
      return jsonResp(rec || {}, "修改已在当前演示会话生效");
    }
    if (method === "POST" && path.includes("/docx")) {
      return jsonResp(null, "纯静态云端演示站暂不生成二进制 Word，请部署完整本地/后端版使用 Word 导出", 400, 400);
    }
    return jsonResp(null, "当前为免安装纯云端体验模式，本地文件上传与视频后台转码请在本地部署版中使用", 400, 400);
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
      if (pane === "stats") {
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
  });
})();
