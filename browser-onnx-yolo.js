"use strict";

// ============================================================================
// 浏览器端真实 YOLOv8 ONNX Runtime Web 推理引擎（零服务器、手机/电脑直跑）
// 支持 Detect (visdrone / surface_crack) 与 Segment (concrete_defect)
// ============================================================================
(function initBrowserOnnxYolo() {
  const ORT_CDNS = [
    {
      js: "./vendor/ort/ort.min.js",
      wasmBase: "./vendor/ort/",
    },
    {
      js: "https://unpkg.com/onnxruntime-web@1.18.0/dist/ort.min.js",
      wasmBase: "https://unpkg.com/onnxruntime-web@1.18.0/dist/",
    },
    {
      js: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/ort.min.js",
      wasmBase: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/",
    },
  ];

  const MODEL_CONFIGS = {
    visdrone: {
      id: "visdrone",
      name: "航拍人车交通检测 (YOLOv8n-VisDrone ONNX)",
      short_name: "人车交通 (VisDrone)",
      url: "./onnx_models/visdrone.onnx",
      sizeMb: 11.7,
      task: "detect",
      imgsz: 640,
      names: ["pedestrian", "people", "bicycle", "car", "van", "truck", "tricycle", "awning-tricycle", "bus", "motor"],
      cnMap: {
        pedestrian: "行人",
        people: "人群",
        bicycle: "自行车",
        car: "轿车",
        van: "面包车",
        truck: "卡车",
        tricycle: "三轮车",
        "awning-tricycle": "篷三轮车",
        bus: "公交/大巴",
        motor: "摩托/电动车",
      },
    },
    concrete_defect: {
      id: "concrete_defect",
      name: "桥梁/混凝土结构病害检测 (YOLOv8n-Seg ONNX)",
      short_name: "桥梁混凝土病害",
      url: "./onnx_models/concrete_defect.onnx",
      sizeMb: 12.6,
      task: "segment",
      imgsz: 640,
      names: ["rebar", "crack"],
      cnMap: { rebar: "露筋/钢筋锈蚀", crack: "混凝土裂缝" },
    },
    surface_crack: {
      id: "surface_crack",
      name: "道路/桥面表面裂缝检测 (YOLOv8n ONNX)",
      short_name: "路面/桥面裂缝",
      url: "./onnx_models/surface_crack.onnx",
      sizeMb: 11.7,
      task: "detect",
      imgsz: 640,
      names: ["crack"],
      cnMap: { crack: "表面裂缝" },
    },
  };

  const PALETTE = [
    "#ef4444", "#f97316", "#eab308", "#22c55e", "#06b6d4",
    "#3b82f6", "#8b5cf6", "#ec4899", "#14b8a6", "#f43f5e",
  ];

  let ortPromise = null;
  const sessionCache = new Map();

  function loadScript(src, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        s.remove();
        reject(new Error("加载超时: " + src));
      }, timeoutMs);
      s.onload = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      s.onerror = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        s.remove();
        reject(new Error("加载失败: " + src));
      };
      document.head.appendChild(s);
    });
  }

  async function ensureOrt(onStatus) {
    if (window.ort) return window.ort;
    if (ortPromise) return ortPromise;
    ortPromise = (async () => {
      let lastErr = null;
      for (const cdn of ORT_CDNS) {
        try {
          onStatus?.("正在加载 ONNX Runtime Web 推理引擎...");
          await loadScript(cdn.js);
          if (window.ort) {
            // GitHub Pages 不提供 COOP/COEP 头，必须单线程 WASM 保障 100% 兼容手机与桌面浏览器
            window.ort.env.wasm.wasmPaths = cdn.wasmBase;
            window.ort.env.wasm.numThreads = 1;
            window.ort.env.wasm.proxy = false;
            return window.ort;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      ortPromise = null;
      throw lastErr || new Error("ONNX Runtime Web 引擎加载失败，请检查网络连接");
    })();
    return ortPromise;
  }

  async function getSession(modelId, onStatus) {
    const cfg = MODEL_CONFIGS[modelId] || MODEL_CONFIGS.visdrone;
    if (sessionCache.has(cfg.id)) return { cfg, session: sessionCache.get(cfg.id) };
    const ort = await ensureOrt(onStatus);
    onStatus?.(`首次加载模型「${cfg.short_name}」(约 ${cfg.sizeMb} MB，后续本地缓存免重复下载)...`);
    const resp = await fetch(cfg.url);
    if (!resp.ok) throw new Error(`模型权重下载失败 (HTTP ${resp.status})`);
    const buf = await resp.arrayBuffer();
    onStatus?.(`正在初始化「${cfg.short_name}」推理会话...`);
    const session = await ort.InferenceSession.create(buf, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });
    sessionCache.set(cfg.id, session);
    return { cfg, session };
  }

  async function loadImageElement(src) {
    let imgSrc = src;
    let objUrl = null;
    if (/^https?:\/\//i.test(String(src || ""))) {
      const resp = await fetch(src, { mode: "cors" });
      if (!resp.ok) throw new Error(`云端图片拉取失败 (HTTP ${resp.status})`);
      const blob = await resp.blob();
      objUrl = URL.createObjectURL(blob);
      imgSrc = objUrl;
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        if (objUrl) URL.revokeObjectURL(objUrl);
        resolve(img);
      };
      img.onerror = () => {
        if (objUrl) URL.revokeObjectURL(objUrl);
        reject(new Error("图片解码失败，请确认文件为 JPG/PNG 格式"));
      };
      img.src = imgSrc;
    });
  }

  function letterboxPreprocess(img, imgsz) {
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    const scale = Math.min(imgsz / iw, imgsz / ih);
    const nw = Math.round(iw * scale);
    const nh = Math.round(ih * scale);
    const padX = Math.floor((imgsz - nw) / 2);
    const padY = Math.floor((imgsz - nh) / 2);

    const canvas = document.createElement("canvas");
    canvas.width = imgsz;
    canvas.height = imgsz;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "rgb(114,114,114)";
    ctx.fillRect(0, 0, imgsz, imgsz);
    ctx.drawImage(img, 0, 0, iw, ih, padX, padY, nw, nh);

    const rgba = ctx.getImageData(0, 0, imgsz, imgsz).data;
    const plane = imgsz * imgsz;
    const input = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      const base = i * 4;
      input[i] = rgba[base] / 255.0;
      input[plane + i] = rgba[base + 1] / 255.0;
      input[2 * plane + i] = rgba[base + 2] / 255.0;
    }
    return { input, iw, ih, scale, padX, padY };
  }

  function iou(a, b) {
    const x1 = Math.max(a.x1, b.x1);
    const y1 = Math.max(a.y1, b.y1);
    const x2 = Math.min(a.x2, b.x2);
    const y2 = Math.min(a.y2, b.y2);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
    const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
    return inter / Math.max(1e-6, areaA + areaB - inter);
  }

  function nms(dets, iouThreshold = 0.45, maxDet = 150) {
    dets.sort((a, b) => b.conf - a.conf);
    const keep = [];
    for (const d of dets) {
      let suppressed = false;
      for (const k of keep) {
        if (k.cls === d.cls && iou(k, d) > iouThreshold) {
          suppressed = true;
          break;
        }
      }
      if (!suppressed) {
        keep.push(d);
        if (keep.length >= maxDet) break;
      }
    }
    return keep;
  }

  function hexToRgba(hex, alpha) {
    const h = hex.replace("#", "");
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function renderAnnotatedCanvas(img, dets, cfg, prep, protoOut) {
    const maxOut = 1440;
    const outScale = Math.min(1.0, maxOut / Math.max(prep.iw, prep.ih));
    const ow = Math.max(1, Math.round(prep.iw * outScale));
    const oh = Math.max(1, Math.round(prep.ih * outScale));

    const canvas = document.createElement("canvas");
    canvas.width = ow;
    canvas.height = oh;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, ow, oh);

    // 若为分割模型 (concrete_defect)，叠加半透明像素级分割掩码
    if (cfg.task === "segment" && protoOut && dets.length) {
      const pData = protoOut.data;
      const [, nm, mh, mw] = protoOut.dims; // [1, 32, 160, 160]
      const maskScale = mw / cfg.imgsz;
      const mCanvas = document.createElement("canvas");
      mCanvas.width = mw;
      mCanvas.height = mh;
      const mCtx = mCanvas.getContext("2d");
      const mImg = mCtx.createImageData(mw, mh);
      const px = mImg.data;

      for (const d of dets) {
        if (!d.maskCoeffs || d.maskCoeffs.length !== nm) continue;
        const col = PALETTE[d.cls % PALETTE.length];
        const cr = parseInt(col.slice(1, 3), 16);
        const cg = parseInt(col.slice(3, 5), 16);
        const cb = parseInt(col.slice(5, 7), 16);
        const bx1 = Math.max(0, Math.floor(d.lbX1 * maskScale));
        const by1 = Math.max(0, Math.floor(d.lbY1 * maskScale));
        const bx2 = Math.min(mw - 1, Math.ceil(d.lbX2 * maskScale));
        const by2 = Math.min(mh - 1, Math.ceil(d.lbY2 * maskScale));
        const area = mh * mw;
        for (let y = by1; y <= by2; y++) {
          for (let x = bx1; x <= bx2; x++) {
            const pIdx = y * mw + x;
            let sum = 0;
            for (let c = 0; c < nm; c++) sum += d.maskCoeffs[c] * pData[c * area + pIdx];
            if (sum > 0.0) {
              const o = pIdx * 4;
              px[o] = cr; px[o + 1] = cg; px[o + 2] = cb; px[o + 3] = 115;
            }
          }
        }
      }
      mCtx.putImageData(mImg, 0, 0);
      // 将 letterbox 有效区域精准映射回原图输出画布
      const sx = prep.padX * maskScale;
      const sy = prep.padY * maskScale;
      const sw = (cfg.imgsz - prep.padX * 2) * maskScale;
      const sh = (cfg.imgsz - prep.padY * 2) * maskScale;
      ctx.drawImage(mCanvas, sx, sy, sw, sh, 0, 0, ow, oh);
    }

    // 绘制检测框与中文标签
    const lw = Math.max(2, Math.round(Math.min(ow, oh) / 300));
    const fs = Math.max(12, Math.round(Math.min(ow, oh) / 42));
    ctx.font = `700 ${fs}px "Microsoft YaHei", system-ui, sans-serif`;
    ctx.textBaseline = "top";

    for (const d of dets) {
      const col = PALETTE[d.cls % PALETTE.length];
      const x1 = d.x1 * outScale;
      const y1 = d.y1 * outScale;
      const w = (d.x2 - d.x1) * outScale;
      const h = (d.y2 - d.y1) * outScale;

      ctx.strokeStyle = col;
      ctx.lineWidth = lw;
      ctx.strokeRect(x1, y1, w, h);
      if (cfg.task !== "segment") {
        ctx.fillStyle = hexToRgba(col, 0.14);
        ctx.fillRect(x1, y1, w, h);
      }

      const label = `${d.labelCn} ${(d.conf * 100).toFixed(0)}%`;
      const tw = ctx.measureText(label).width + 8;
      const th = fs + 6;
      const ly = y1 >= th ? y1 - th : y1;
      ctx.fillStyle = col;
      ctx.fillRect(x1, ly, tw, th);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(label, x1 + 4, ly + 3);
    }

    return canvas.toDataURL("image/jpeg", 0.86);
  }

  async function infer(imageSrc, modelId = "visdrone", options = {}) {
    const confThr = Number(options.conf ?? 0.25);
    const iouThr = Number(options.iou ?? 0.45);
    const onStatus = options.onStatus;

    const t0 = performance.now();
    const { cfg, session } = await getSession(modelId, onStatus);
    const img = await loadImageElement(imageSrc);

    onStatus?.(`正在浏览器端执行「${cfg.short_name}」真实推理...`);
    // 让出一帧确保 UI 状态文字立即刷新
    await new Promise((r) => setTimeout(r, 25));

    const prep = letterboxPreprocess(img, cfg.imgsz);
    const tensor = new window.ort.Tensor("float32", prep.input, [1, 3, cfg.imgsz, cfg.imgsz]);
    const inputName = session.inputNames[0];
    const outputs = await session.run({ [inputName]: tensor });

    const out0 = outputs[session.outputNames[0]];
    const out1 = session.outputNames.length > 1 ? outputs[session.outputNames[1]] : null;
    const data = out0.data;
    const [, ch, numBoxes] = out0.dims; // [1, 4+nc(+32), 8400]
    const nc = cfg.names.length;
    const hasMasks = cfg.task === "segment" && ch >= 4 + nc + 32;

    const candidates = [];
    for (let i = 0; i < numBoxes; i++) {
      let bestScore = 0;
      let bestCls = 0;
      for (let c = 0; c < nc; c++) {
        const sc = data[(4 + c) * numBoxes + i];
        if (sc > bestScore) {
          bestScore = sc;
          bestCls = c;
        }
      }
      if (bestScore < confThr) continue;

      const cx = data[0 * numBoxes + i];
      const cy = data[1 * numBoxes + i];
      const bw = data[2 * numBoxes + i];
      const bh = data[3 * numBoxes + i];
      const lbX1 = cx - bw / 2;
      const lbY1 = cy - bh / 2;
      const lbX2 = cx + bw / 2;
      const lbY2 = cy + bh / 2;

      const x1 = Math.max(0, Math.min(prep.iw, (lbX1 - prep.padX) / prep.scale));
      const y1 = Math.max(0, Math.min(prep.ih, (lbY1 - prep.padY) / prep.scale));
      const x2 = Math.max(0, Math.min(prep.iw, (lbX2 - prep.padX) / prep.scale));
      const y2 = Math.max(0, Math.min(prep.ih, (lbY2 - prep.padY) / prep.scale));
      if (x2 - x1 < 2 || y2 - y1 < 2) continue;

      let maskCoeffs = null;
      if (hasMasks) {
        maskCoeffs = new Float32Array(32);
        for (let m = 0; m < 32; m++) {
          maskCoeffs[m] = data[(4 + nc + m) * numBoxes + i];
        }
      }

      const en = cfg.names[bestCls] || String(bestCls);
      candidates.push({
        cls: bestCls,
        labelEn: en,
        labelCn: cfg.cnMap[en] || en,
        conf: bestScore,
        x1, y1, x2, y2,
        lbX1, lbY1, lbX2, lbY2,
        maskCoeffs,
      });
    }

    const kept = nms(candidates, iouThr);
    const countsCn = {};
    let maxConf = 0;
    for (const d of kept) {
      countsCn[d.labelCn] = (countsCn[d.labelCn] || 0) + 1;
      if (d.conf > maxConf) maxConf = d.conf;
    }

    const annotatedDataUrl = renderAnnotatedCanvas(img, kept, cfg, prep, out1);
    const elapsedMs = Math.round(performance.now() - t0);

    return {
      model_id: cfg.id,
      model_name: cfg.name,
      model_short: cfg.short_name,
      total: kept.length,
      max_conf: Number(maxConf.toFixed(4)),
      counts_cn: countsCn,
      detections: kept.map((d) => ({
        class_en: d.labelEn,
        class_cn: d.labelCn,
        conf: Number(d.conf.toFixed(4)),
        bbox: [Math.round(d.x1), Math.round(d.y1), Math.round(d.x2), Math.round(d.y2)],
      })),
      annotated_data_url: annotatedDataUrl,
      image_width: prep.iw,
      image_height: prep.ih,
      elapsed_ms: elapsedMs,
    };
  }

  window.BrowserOnnxYolo = {
    MODEL_CONFIGS,
    infer,
  };
})();
