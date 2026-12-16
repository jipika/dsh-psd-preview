import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PNG } from 'pngjs';
import { readPsd, writePsdBuffer } from 'ag-psd';

/**
 * Find a local Chromium/Chrome executable without downloading a browser.
 */
export function findChromiumExecutable() {
  const envCandidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  ].filter(Boolean);

  for (const p of envCandidates) {
    if (fs.existsSync(p)) return p;
  }

  // Check Playwright browser cache (~/.cache/ms-playwright or ~/Library/Caches/ms-playwright)
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter(Boolean);

  for (const dir of cacheDirs) {
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir).filter((name) => /^chromium-\d+/.test(name)).sort().reverse();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const base = path.join(dir, entry);
      const macCandidates = [
        path.join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(base, 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(base, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(base, 'chrome-linux', 'chrome'),
      ];
      for (const cand of macCandidates) {
        if (fs.existsSync(cand)) return cand;
      }
    }
  }

  // Common system browsers on macOS / Linux
  const sysCandidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Arc.app/Contents/MacOS/Arc',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const cand of sysCandidates) {
    if (fs.existsSync(cand)) return cand;
  }

  return null;
}

/**
 * Crop transparent margins from a PNG buffer and return tight bounds + RGBA data.
 */
export function cropPngBuffer(buf, alphaThreshold = 0) {
  const png = PNG.sync.read(buf);
  return cropImageData(
    {
      width: png.width,
      height: png.height,
      data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength),
    },
    alphaThreshold,
  );
}

export function cropImageData(imageData, alphaThreshold = 0) {
  const { width, height, data } = imageData;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (data[rowOff + x * 4 + 3] > alphaThreshold) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }

  if (x1 < x0 || y1 < y0) return null;
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcStart = ((y0 + y) * width + x0) * 4;
    out.set(data.subarray(srcStart, srcStart + cw * 4), y * cw * 4);
  }
  return { left: x0, top: y0, width: cw, height: ch, data: out };
}

export function readPngFile(filePath) {
  const png = PNG.sync.read(fs.readFileSync(filePath));
  return {
    width: png.width,
    height: png.height,
    data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength),
  };
}

export function writePngFile(filePath, width, height, rgbaData) {
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgbaData.buffer, rgbaData.byteOffset, rgbaData.byteLength);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

export function solidImageData(width, height, rgb = [255, 255, 255, 255]) {
  const data = new Uint8ClampedArray(width * height * 4);
  const [r, g, b, a = 255] = rgb;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width, height, data };
}

export function parseCssColor(str, fallback = { r: 24, g: 24, b: 27 }) {
  if (!str) return fallback;
  const m = /rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(str);
  if (m) {
    return {
      r: Math.max(0, Math.min(255, Math.round(Number(m[1])))),
      g: Math.max(0, Math.min(255, Math.round(Number(m[2])))),
      b: Math.max(0, Math.min(255, Math.round(Number(m[3])))),
    };
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(str.trim());
  if (hex) {
    const h = hex[1].length === 3
      ? hex[1].split('').map((c) => c + c).join('')
      : hex[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }
  return fallback;
}

/**
 * Map CSS font-family + weight to a Photoshop PostScript font name.
 * Prefers macOS system Chinese/Latin PostScript names so PSD opens cleanly on macOS Photoshop/Photopea.
 */
export function toPsFontName(fontFamily, fontWeight = 400, hasCjk = false) {
  const lower = (fontFamily || '').toLowerCase();
  const weight = Number(fontWeight) || 400;

  if (lower.includes('puhuiti') || lower.includes('普惠')) {
    if (weight >= 900) return 'AlibabaPuHuiTi_3_105_Heavy';
    if (weight >= 700) return 'AlibabaPuHuiTi_3_85_Bold';
    if (weight >= 500) return 'AlibabaPuHuiTi_3_65_Medium';
    return 'AlibabaPuHuiTi_3_55_Regular';
  }
  if (lower.includes('noto sans sc') || lower.includes('source han sans') || lower.includes('思源黑体')) {
    if (weight >= 700) return 'NotoSansSC-Bold';
    if (weight >= 500) return 'NotoSansSC-Medium';
    return 'NotoSansSC-Regular';
  }
  if (lower.includes('noto serif sc') || lower.includes('source han serif') || lower.includes('思源宋体')) {
    if (weight >= 700) return 'NotoSerifSC-Bold';
    return 'NotoSerifSC-Regular';
  }
  if (lower.includes('pingfang') || lower.includes('苹方')) {
    if (weight >= 600) return 'PingFangSC-Semibold';
    if (weight >= 500) return 'PingFangSC-Medium';
    if (weight <= 300) return 'PingFangSC-Light';
    return 'PingFangSC-Regular';
  }
  if (lower.includes('songti') || lower.includes('simsun') || lower.includes('宋体')) {
    return weight >= 700 ? 'STSongti-SC-Bold' : 'STSongti-SC-Regular';
  }
  if (lower.includes('heiti') || lower.includes('yahei') || lower.includes('黑体') || lower.includes('雅黑')) {
    return weight >= 600 ? 'STHeitiSC-Medium' : 'STHeitiSC-Light';
  }
  if (lower.includes('hiragino')) {
    return weight >= 600 ? 'HiraginoSansGB-W6' : 'HiraginoSansGB-W3';
  }

  if (hasCjk) {
    if (lower.includes('serif') && !lower.includes('sans')) {
      return weight >= 700 ? 'STSongti-SC-Bold' : 'STSongti-SC-Regular';
    }
    if (weight >= 600) return 'PingFangSC-Semibold';
    if (weight >= 500) return 'PingFangSC-Medium';
    return 'PingFangSC-Regular';
  }

  // Latin fonts
  if (lower.includes('inter')) {
    if (weight >= 700) return 'Inter-Bold';
    if (weight >= 600) return 'Inter-SemiBold';
    if (weight >= 500) return 'Inter-Medium';
    return 'Inter-Regular';
  }
  if (lower.includes('sf pro') || lower.includes('-apple-system') || lower.includes('blinkmacsystemfont')) {
    if (weight >= 700) return 'HelveticaNeue-Bold';
    if (weight >= 500) return 'HelveticaNeue-Medium';
    return 'HelveticaNeue';
  }
  if (lower.includes('georgia')) return weight >= 700 ? 'Georgia-Bold' : 'Georgia';
  if (lower.includes('times')) return weight >= 700 ? 'TimesNewRomanPS-BoldMT' : 'TimesNewRomanPSMT';
  if (lower.includes('mono') || lower.includes('menlo') || lower.includes('courier')) {
    return weight >= 700 ? 'Menlo-Bold' : 'Menlo-Regular';
  }
  if (lower.includes('serif') && !lower.includes('sans')) {
    return weight >= 700 ? 'TimesNewRomanPS-BoldMT' : 'TimesNewRomanPSMT';
  }

  return weight >= 700 ? 'HelveticaNeue-Bold' : (weight >= 500 ? 'HelveticaNeue-Medium' : 'HelveticaNeue');
}

/**
 * Build ag-psd text engine object using physically exact PPI/transform math:
 * Rendered pixel height in Photoshop = fontSizePt * (PPI / 72).
 * So with S = PPI / 72, fontSizePt = targetPixelSize / S, boxBounds = [0, 0, boxW/S, boxH/S].
 */
export function buildPsdTextObject({
  text,
  left,
  top,
  width,
  height,
  pixelFontSize,
  fontName,
  color = { r: 24, g: 24, b: 27 },
  justification = 'left',
  tracking = 0,
  leadingPx = null,
  fauxBold = false,
  fauxItalic = false,
  angle = 0,
  pivotX = null,
  pivotY = null,
  unrotatedWidth = null,
  unrotatedHeight = null,
  ppi = 72,
  shapeType = 'box',
}) {
  const S = ppi / 72;
  const fontSizePt = Math.max(1, Math.round((pixelFontSize / S) * 100) / 100);
  const cleanText = String(text || '').replace(/\r\n/g, '\r').replace(/\n/g, '\r');

  let transform;
  let boxBounds;
  let tLeft = left;
  let tTop = top;
  let tRight = left + width;
  let tBottom = top + height;

  // Give slight horizontal cushion so Photoshop doesn't wrap last character unexpectedly
  const padW = Math.max(4, Math.ceil(pixelFontSize * 0.25));
  const padH = Math.max(2, Math.ceil(pixelFontSize * 0.15));

  if (Math.abs(angle) < 0.01) {
    transform = [S, 0, 0, S, left, top];
    boxBounds = [0, 0, (width + padW) / S, (height + padH) / S];
  } else {
    const rad = (angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const bw = (unrotatedWidth || width) + padW;
    const bh = (unrotatedHeight || height) + padH;
    const px = pivotX != null ? pivotX : left + width / 2;
    const py = pivotY != null ? pivotY : top + height / 2;
    const hw = (Math.abs(bw * cos) + Math.abs(bh * sin)) / 2;
    const hh = (Math.abs(bw * sin) + Math.abs(bh * cos)) / 2;
    const e = px - (bw * cos - bh * sin) / 2;
    const f = py - (bw * sin + bh * cos) / 2;
    transform = [S * cos, S * sin, -S * sin, S * cos, e, f];
    boxBounds = [0, 0, bw / S, bh / S];
    tLeft = px - hw;
    tTop = py - hh;
    tRight = px + hw;
    tBottom = py + hh;
  }

  const style = {
    font: { name: fontName || 'PingFangSC-Regular', script: 0, type: 0, synthetic: 0 },
    fontSize: fontSizePt,
    fauxBold: Boolean(fauxBold),
    fauxItalic: Boolean(fauxItalic),
    fillColor: color,
    fillFlag: true,
    tracking: Math.round(tracking || 0),
  };
  if (leadingPx && leadingPx > 0) {
    style.leading = Math.round((leadingPx / S) * 100) / 100;
    style.autoLeading = false;
  }

  const textObj = {
    text: cleanText,
    orientation: 'horizontal',
    antiAlias: 'smooth',
    gridding: 'none',
    transform,
    left: Math.round(tLeft),
    top: Math.round(tTop),
    right: Math.round(tRight),
    bottom: Math.round(tBottom),
    shapeType,
    style,
    paragraphStyle: { justification },
    styleRuns: [{ length: cleanText.length, style: { ...style } }],
    paragraphStyleRuns: [{ length: cleanText.length, style: { justification } }],
  };

  if (shapeType === 'box') {
    textObj.boxBounds = boxBounds;
  }
  return textObj;
}

/**
 * Compile a manifest JSON object (top-to-bottom visual layer order, supporting nested groups)
 * into a PSD file buffer and write it to disk, then read back to validate.
 */
export function writePsdFromManifest(manifest, rootDir, outputPath) {
  const ppi = Number(manifest.ppi) || 72;
  const width = Number(manifest.width);
  const height = Number(manifest.height);

  function convertNode(node) {
    if (node.type === 'group' || Array.isArray(node.children)) {
      const children = (node.children || []).map(convertNode).filter(Boolean).reverse();
      return {
        name: String(node.name || 'Group').slice(0, 80),
        opened: node.opened !== false,
        hidden: node.visible === false,
        opacity: node.opacity == null ? 1 : Number(node.opacity),
        children,
      };
    }

    const fullPath = path.isAbsolute(node.file) ? node.file : path.join(rootDir, node.file);
    let layer = {
      name: String(node.name || 'Layer').slice(0, 80),
      hidden: node.visible === false,
      opacity: node.opacity == null ? 1 : Number(node.opacity),
      blendMode: node.blendMode || 'normal',
    };

    let bounds = null;
    if (node.file && fs.existsSync(fullPath)) {
      const raw = readPngFile(fullPath);
      if (node.left != null && node.top != null && raw.width <= width && raw.height <= height && node.preCropped) {
        layer.left = Math.round(node.left);
        layer.top = Math.round(node.top);
        layer.right = layer.left + raw.width;
        layer.bottom = layer.top + raw.height;
        layer.imageData = raw;
        bounds = { left: layer.left, top: layer.top, width: raw.width, height: raw.height };
      } else {
        const cropped = cropImageData(raw, 0);
        if (cropped) {
          layer.left = cropped.left + (node.offsetX || 0);
          layer.top = cropped.top + (node.offsetY || 0);
          layer.right = layer.left + cropped.width;
          layer.bottom = layer.top + cropped.height;
          layer.imageData = { width: cropped.width, height: cropped.height, data: cropped.data };
          bounds = { left: layer.left, top: layer.top, width: cropped.width, height: cropped.height };
        }
      }
    }

    if (node.text) {
      const t = node.text;
      const bLeft = t.left != null ? t.left : (bounds ? bounds.left : (t.x || 0));
      const bTop = t.top != null ? t.top : (bounds ? bounds.top : (t.y || 0));
      const bW = t.width != null ? t.width : (bounds ? bounds.width : Math.max(20, (t.fontSize || 24) * String(t.text || '').length));
      const bH = t.height != null ? t.height : (bounds ? bounds.height : Math.max(16, (t.fontSize || 24) * 1.4));
      const hasCjk = /[\u4e00-\u9fff]/.test(t.text || '');
      const fontName = t.psFont || toPsFontName(t.font || t.fontFamily || '', t.fontWeight || 400, hasCjk);
      const col = Array.isArray(t.color)
        ? { r: t.color[0], g: t.color[1], b: t.color[2] }
        : (typeof t.color === 'string' ? parseCssColor(t.color) : (t.color || { r: 24, g: 24, b: 27 }));

      layer.text = buildPsdTextObject({
        text: t.text,
        left: bLeft,
        top: bTop,
        width: bW,
        height: bH,
        pixelFontSize: t.pixelFontSize || t.fontSize || 24,
        fontName,
        color: col,
        justification: t.justification || 'left',
        tracking: t.tracking || 0,
        leadingPx: t.leadingPx || null,
        fauxBold: Boolean(t.fauxBold),
        fauxItalic: Boolean(t.fauxItalic),
        angle: t.angle || 0,
        pivotX: t.pivotX ?? null,
        pivotY: t.pivotY ?? null,
        unrotatedWidth: t.unrotatedWidth ?? null,
        unrotatedHeight: t.unrotatedHeight ?? null,
        ppi,
        shapeType: t.shapeType || 'box',
      });
    }

    return layer;
  }

  let composite;
  if (manifest.preview) {
    const previewPath = path.isAbsolute(manifest.preview) ? manifest.preview : path.join(rootDir, manifest.preview);
    if (fs.existsSync(previewPath)) {
      composite = readPngFile(previewPath);
    }
  }
  if (!composite) {
    composite = solidImageData(width, height, [255, 255, 255, 255]);
  }

  const psd = {
    width,
    height,
    channels: 3,
    bitsPerChannel: 8,
    colorMode: 3,
    imageResources: {
      resolutionInfo: {
        horizontalResolution: ppi,
        horizontalResolutionUnit: 'PPI',
        verticalResolution: ppi,
        verticalResolutionUnit: 'PPI',
        widthUnit: 'Pixels',
        heightUnit: 'Pixels',
      },
    },
    imageData: composite,
    children: (manifest.layers || []).map(convertNode).filter(Boolean).reverse(),
  };

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const buf = writePsdBuffer(psd, { compress: true, useImageData: true, generateThumbnail: false });
  fs.writeFileSync(outputPath, buf);

  return validatePsdFile(outputPath);
}

/**
 * Read back a PSD file and return a structured validation summary.
 */
export function validatePsdFile(psdPath) {
  const buf = fs.readFileSync(psdPath);
  const parsed = readPsd(buf, {
    skipLayerImageData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  });

  const stats = {
    file: psdPath,
    bytes: buf.length,
    width: parsed.width,
    height: parsed.height,
    ppi: parsed.imageResources?.resolutionInfo?.horizontalResolution || 72,
    groups: 0,
    totalLayers: 0,
    textLayers: 0,
    hiddenLayers: 0,
    badTextTransforms: 0,
    tree: [],
  };

  function walk(nodes, depth = 0) {
    if (!Array.isArray(nodes)) return;
    // Reverse for top-to-bottom human reading order
    for (const node of [...nodes].reverse()) {
      const isGroup = Array.isArray(node.children);
      if (isGroup) stats.groups++;
      else stats.totalLayers++;
      if (node.hidden) stats.hiddenLayers++;
      if (node.text) {
        stats.textLayers++;
        const sExpected = stats.ppi / 72;
        const sx = node.text.transform ? Math.hypot(node.text.transform[0], node.text.transform[1]) : 1;
        if (Math.abs(sx - sExpected) > 0.05) stats.badTextTransforms++;
      }
      const w = (node.right || 0) - (node.left || 0);
      const h = (node.bottom || 0) - (node.top || 0);
      stats.tree.push({
        depth,
        name: node.name,
        kind: isGroup ? 'group' : (node.text ? 'text' : 'raster'),
        hidden: Boolean(node.hidden),
        bounds: isGroup ? null : [node.left || 0, node.top || 0, w, h],
      });
      if (isGroup) walk(node.children, depth + 1);
    }
  }

  walk(parsed.children || []);
  return stats;
}
