"use strict";

// ============================================================================
// 双图卷帘对比（原图 / 检测图 或 多期巡检影像对比）模块
// ============================================================================
export function initCompareModal() {
  const modal = document.getElementById("compareModal");
  const slider = document.getElementById("compareSlider");
  const overlayWrap = document.getElementById("compareOverlayWrap");
  const divider = document.getElementById("compareDivider");
  const leftImg = document.getElementById("compareLeftImg");
  const rightImg = document.getElementById("compareRightImg");
  const leftBadge = document.getElementById("compareLeftLabel");
  const rightBadge = document.getElementById("compareRightLabel");
  const titleEl = document.getElementById("compareTitle");

  if (!modal || !slider) {
    return { open: () => {}, close: () => {} };
  }

  const applySplit = (pct) => {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 50));
    if (overlayWrap) overlayWrap.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
    if (divider) divider.style.left = `${clamped}%`;
  };

  slider.addEventListener("input", (e) => applySplit(e.target.value));
  document.getElementById("btnCloseCompare")?.addEventListener("click", () => {
    modal.classList.add("hidden");
  });

  const open = ({ title, leftUrl, leftLabel, rightUrl, rightLabel }) => {
    if (!leftUrl || !rightUrl) return;
    if (titleEl) titleEl.textContent = title || "双图卷帘对比";
    if (leftBadge) leftBadge.textContent = leftLabel || "左侧影像";
    if (rightBadge) rightBadge.textContent = rightLabel || "右侧影像";
    if (leftImg) leftImg.src = leftUrl;
    if (rightImg) rightImg.src = rightUrl;
    slider.value = "50";
    applySplit(50);
    modal.classList.remove("hidden");
  };

  const close = () => modal.classList.add("hidden");

  return { open, close };
}
