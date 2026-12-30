"use strict";

// ============================================================================
// 纯浏览器零依赖标准 OOXML (.docx) Word 文档生成器（支持嵌入真实原图与检测标注图）
// 兼容 Microsoft Word / WPS Office / LibreOffice / python-docx
// ============================================================================
(function initBrowserDocxBuilder() {
  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function utf8(str) {
    return new TextEncoder().encode(String(str));
  }

  function buildZipStore(entries) {
    // entries: [{ name: string, data: Uint8Array }]
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const ent of entries) {
      const nameBytes = utf8(ent.name);
      const data = ent.data instanceof Uint8Array ? ent.data : utf8(ent.data);
      const crc = crc32(data);
      const size = data.length;

      const lh = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lv.setUint16(8, 0, true); // STORE
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0x5621, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      localParts.push(lh, data);

      const ch = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x5621, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);
      centralParts.push(ch);

      offset += lh.length + size;
    }

    const centralStart = offset;
    let centralSize = 0;
    for (const c of centralParts) centralSize += c.length;

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, centralStart, true);
    ev.setUint16(20, 0, true);

    const totalLen = offset + centralSize + eocd.length;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const part of localParts) {
      out.set(part, pos);
      pos += part.length;
    }
    for (const part of centralParts) {
      out.set(part, pos);
      pos += part.length;
    }
    out.set(eocd, pos);
    return out;
  }

  function escXml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  async function urlToJpegAsset(url, maxDim = 1100) {
    if (!url) return null;
    let objUrl = null;
    try {
      let imgSrc = url;
      if (/^https?:\/\//i.test(String(url))) {
        const resp = await fetch(url, { mode: "cors" });
        if (!resp.ok) return null;
        objUrl = URL.createObjectURL(await resp.blob());
        imgSrc = objUrl;
      }
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.crossOrigin = "anonymous";
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = imgSrc;
      });
      if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;
      const sc = Math.min(1, maxDim / Math.max(iw, ih));
      const w = Math.max(1, Math.round(iw * sc));
      const h = Math.max(1, Math.round(ih * sc));
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const dataUrl = c.toDataURL("image/jpeg", 0.84);
      const b64 = dataUrl.split(",")[1];
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return { bytes, width: w, height: h };
    } catch {
      return null;
    }
  }

  function wParagraph(text, { bold = false, sizeHalfPt = 21, color = "1E293B", align = "left", spaceBefore = 60, spaceAfter = 80 } = {}) {
    return `<w:p>
      <w:pPr>
        <w:jc w:val="${align}"/>
        <w:spacing w:before="${spaceBefore}" w:after="${spaceAfter}"/>
      </w:pPr>
      <w:r>
        <w:rPr>
          <w:rFonts w:ascii="Microsoft YaHei" w:hAnsi="Microsoft YaHei" w:eastAsia="Microsoft YaHei"/>
          ${bold ? "<w:b/>" : ""}
          <w:color w:val="${color}"/>
          <w:sz w:val="${sizeHalfPt}"/>
          <w:szCs w:val="${sizeHalfPt}"/>
        </w:rPr>
        <w:t xml:space="preserve">${escXml(text)}</w:t>
      </w:r>
    </w:p>`;
  }

  function wHeading(text, level = 1) {
    const sz = level === 0 ? 34 : level === 1 ? 26 : 23;
    const align = level === 0 ? "center" : "left";
    const col = level === 0 ? "0F172A" : "0F766E";
    return wParagraph(text, { bold: true, sizeHalfPt: sz, color: col, align, spaceBefore: level === 0 ? 60 : 180, spaceAfter: 100 });
  }

  function wTable(headers, rows) {
    const colW = Math.floor(9000 / Math.max(1, headers.length));
    const cellXml = (txt, isHead, bg) => `<w:tc>
      <w:tcPr>
        <w:tcW w:w="${colW}" w:type="dxa"/>
        <w:shd w:val="clear" w:color="auto" w:fill="${bg}"/>
        <w:tcMar><w:top w:w="70" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tcMar>
      </w:tcPr>
      ${wParagraph(String(txt ?? "-"), { bold: isHead, sizeHalfPt: 18, color: isHead ? "FFFFFF" : "1E293B", spaceBefore: 10, spaceAfter: 10 })}
    </w:tc>`;

    const headRow = `<w:tr>${headers.map((h) => cellXml(h, true, "1E3A5F")).join("")}</w:tr>`;
    const bodyRows = rows
      .map((r, idx) => `<w:tr>${r.map((v) => cellXml(v, false, idx % 2 === 1 ? "F8FAFC" : "FFFFFF")).join("")}</w:tr>`)
      .join("");

    return `<w:tbl>
      <w:tblPr>
        <w:tblW w:w="9000" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        </w:tblBorders>
      </w:tblPr>
      ${headRow}${bodyRows}
    </w:tbl>`;
  }

  function wImageParagraph(rId, docPrId, imgW, imgH, maxInches = 5.6) {
    const maxCx = Math.round(maxInches * 914400);
    const maxCy = Math.round(4.1 * 914400);
    const ratio = imgH / Math.max(1, imgW);
    let cx = maxCx;
    let cy = Math.round(cx * ratio);
    if (cy > maxCy) {
      cy = maxCy;
      cx = Math.round(cy / Math.max(0.01, ratio));
    }
    return `<w:p>
      <w:pPr><w:jc w:val="center"/><w:spacing w:before="80" w:after="100"/></w:pPr>
      <w:r>
        <w:drawing>
          <wp:inline distT="0" distB="0" distL="0" distR="0"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
            <wp:extent cx="${cx}" cy="${cy}"/>
            <wp:docPr id="${docPrId}" name="Picture ${docPrId}"/>
            <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
                  <pic:nvPicPr>
                    <pic:cNvPr id="${docPrId}" name="img_${docPrId}.jpg"/>
                    <pic:cNvPicPr/>
                  </pic:nvPicPr>
                  <pic:blipFill>
                    <a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
                    <a:stretch><a:fillRect/></a:stretch>
                  </pic:blipFill>
                  <pic:spPr>
                    <a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
                    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                  </pic:spPr>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>`;
  }

  function markdownToParagraphs(md) {
    const lines = String(md || "").split(/\r?\n/);
    const out = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith("### ")) {
        out.push(wHeading(line.slice(4), 2));
      } else if (line.startsWith("## ")) {
        out.push(wHeading(line.slice(3), 1));
      } else if (line.startsWith("# ")) {
        out.push(wHeading(line.slice(2), 1));
      } else {
        const clean = line.replace(/^[-*]\s+/, "• ").replace(/\*\*(.*?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
        out.push(wParagraph(clean, { sizeHalfPt: 20, spaceBefore: 30, spaceAfter: 50 }));
      }
    }
    return out.join("");
  }

  async function buildDocxBlob({ title, subtitle, metaRows = [], images = [], reportMarkdown = "", reviewBlock = "" }) {
    const rels = [];
    const mediaEntries = [];
    let bodyXml = "";

    bodyXml += wHeading(title || "湘潭市无人机巡检分析报告", 0);
    if (subtitle) {
      bodyXml += wParagraph(subtitle, { sizeHalfPt: 18, color: "64748B", align: "center", spaceBefore: 0, spaceAfter: 160 });
    }

    if (metaRows.length) {
      bodyXml += wHeading("一、基础元数据与检测概览", 1);
      bodyXml += wTable(["参数项", "参数值"], metaRows);
    }

    const loadedImgs = [];
    for (let i = 0; i < images.length; i++) {
      const item = images[i];
      const asset = await urlToJpegAsset(item.url);
      if (asset) loadedImgs.push({ caption: item.caption || `附图 ${i + 1}`, asset });
    }

    if (loadedImgs.length) {
      bodyXml += wHeading("二、实拍影像与 AI 检测标注对照", 1);
      loadedImgs.forEach((im, idx) => {
        const rId = `rIdImg${idx + 1}`;
        const fname = `media/img${idx + 1}.jpg`;
        rels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${fname}"/>`);
        mediaEntries.push({ name: `word/${fname}`, data: im.asset.bytes });
        bodyXml += wParagraph(im.caption, { bold: true, sizeHalfPt: 19, color: "334155", align: "center", spaceBefore: 100, spaceAfter: 20 });
        bodyXml += wImageParagraph(rId, idx + 10, im.asset.width, im.asset.height);
      });
    }

    if (reportMarkdown) {
      bodyXml += wHeading("三、智能检测与 DeepSeek 复检分析正文", 1);
      bodyXml += markdownToParagraphs(reportMarkdown);
    }

    if (reviewBlock) {
      bodyXml += wHeading("四、人工复核与处置意见", 1);
      bodyXml += markdownToParagraphs(reviewBlock);
    }

    bodyXml += wParagraph(
      `本报告由「湘潭市无人机巡检数据管理系统」自动生成，生成时间：${new Date().toLocaleString("zh-CN")}`,
      { sizeHalfPt: 16, color: "94A3B8", align: "right", spaceBefore: 200, spaceAfter: 0 }
    );

    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${bodyXml}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

    const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${rels.join("\n  ")}
</Relationships>`;

    const zipBytes = buildZipStore([
      { name: "[Content_Types].xml", data: utf8(contentTypes) },
      { name: "_rels/.rels", data: utf8(rootRels) },
      { name: "word/document.xml", data: utf8(documentXml) },
      { name: "word/_rels/document.xml.rels", data: utf8(docRels) },
      ...mediaEntries,
    ]);
    return new Blob([zipBytes], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1000);
  }

  window.BrowserDocxBuilder = {
    buildDocxBlob,
    triggerDownload,
  };
})();
