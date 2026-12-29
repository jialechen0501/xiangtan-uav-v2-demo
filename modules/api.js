"use strict";

import { showToast } from "./markdown.js";

// ============================================================================
// 统一 HTTP API 客户端与 GeoJSON 导出模块
// ============================================================================
export function createApiClient({ getToken, onUnauthorized }) {
  async function apiFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    const token = getToken();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    if (options.jsonBody !== undefined) {
      headers.set("Content-Type", "application/json");
      options.body = JSON.stringify(options.jsonBody);
      delete options.jsonBody;
    }
    options.headers = headers;

    const resp = await fetch(url, options);
    const text = await resp.text();
    let res = null;
    try {
      res = text ? JSON.parse(text) : {};
    } catch {
      res = { code: resp.status, message: text.slice(0, 180) || `请求失败 (${resp.status})` };
    }

    if (resp.status === 401 && url !== "/api/auth/login" && token) {
      onUnauthorized?.(res.message || "登录已过期，请重新登录");
      throw new Error(res.message || "登录已过期，请重新登录");
    }

    if (!resp.ok || res.code !== 200) {
      throw new Error(res.message || `请求失败 (${resp.status})`);
    }
    return res.data;
  }

  async function exportGeoJson(filters, name) {
    try {
      const token = getToken();
      const resp = await fetch("/api/inspections/export-geojson", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify(filters),
      });
      if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).message || "HTTP " + resp.status);
      const url = URL.createObjectURL(await resp.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      showToast(`已导出 ${name}`, "ok");
    } catch (err) {
      showToast("导出失败：" + err.message, "err");
    }
  }

  return { apiFetch, exportGeoJson };
}
