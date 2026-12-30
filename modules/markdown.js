"use strict";

// ============================================================================
// 通用文本转义、简易 Markdown 渲染与媒体路径编码模块
// ============================================================================
export function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function encodeMediaRelPath(relPath) {
  const s = String(relPath || "");
  if (/^(https?:|data:|blob:)/i.test(s)) return s;
  return "./media/" + s.split("/").map(encodeURIComponent).join("/");
}

export function reviewStatusClass(status) {
  if (status === "正常") return "normal";
  if (status === "异常待处置") return "abnormal";
  if (status === "已复核归档") return "archived";
  return "pending";
}

export function renderSimpleMarkdown(md) {
  const esc = String(md || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inlineFmt = (s) => s.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const lines = esc.split(/\r?\n/);
  const out = [];
  let inList = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      continue;
    }
    if (line.startsWith("#### ")) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      out.push(`<h4>${inlineFmt(line.slice(5))}</h4>`);
    } else if (line.startsWith("### ")) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      out.push(`<h3>${inlineFmt(line.slice(4))}</h3>`);
    } else if (line.startsWith("- ")) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${inlineFmt(line.slice(2))}</li>`);
    } else {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      out.push(`<p style="margin:4px 0;">${inlineFmt(line)}</p>`);
    }
  }
  if (inList) out.push("</ul>");
  return out.join("");
}

export function showToast(message, type = "info", durationMs = 3200) {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = `toast-item ${type}`;
  el.textContent = String(message || "");
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, durationMs);
}
