#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import {
  cropPngBuffer,
  findChromiumExecutable,
  parseCssColor,
  toPsFontName,
  writePngFile,
  writePsdFromManifest,
} from './psd-utils.mjs';

function parseArgs(argv) {
  const opts = {
    input: null,
    out: null,
    outDir: null,
    width: 1440,
    height: null,
    selector: null,
    dpi: 72,
    dpr: null,
    waitMs: 500,
    extractImages: true,
    flatGroups: false,
    shadowPad: 24,
  };

  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a === '-o') opts.out = argv[++i];
    else if (a === '--out-dir') opts.outDir = argv[++i];
    else if (a === '--width' || a === '-w') opts.width = Number(argv[++i]);
    else if (a === '--height' || a === '-h') opts.height = Number(argv[++i]);
    else if (a === '--selector' || a === '-s') opts.selector = argv[++i];
    else if (a === '--dpi') opts.dpi = Number(argv[++i]);
    else if (a === '--dpr') opts.dpr = Number(argv[++i]);
    else if (a === '--wait') opts.waitMs = Number(argv[++i]);
    else if (a === '--no-images') opts.extractImages = false;
    else if (a === '--flat-groups') opts.flatGroups = true;
    else if (a === '--shadow-pad') opts.shadowPad = Number(argv[++i]);
    else if (!a.startsWith('-')) pos.push(a);
  }
  opts.input = pos[0] || null;
  if (opts.dpr == null) {
    opts.dpr = opts.dpi >= 200 ? opts.dpi / 96 : 1;
  }
  return opts;
}

function slug(str, fallback = 'layer') {
  const s = String(str || '')
    .replace(/[\s/\\:*?"<>|]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return s || fallback;
}

function clampClip(rect, canvasW, canvasH, pad = 0) {
  const x0 = Math.max(0, Math.floor(rect.x - pad));
  const y0 = Math.max(0, Math.floor(rect.y - pad));
  const x1 = Math.min(canvasW, Math.ceil(rect.x + rect.width + pad));
  const y1 = Math.min(canvasH, Math.ceil(rect.y + rect.height + pad));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.input) {
    console.error(
      'Usage: node html-to-psd.mjs <input.html|url> [--out file.psd] [--out-dir dir] [--width 1440] [--height auto] [--selector .poster] [--dpi 72|300] [--dpr 1|2]',
    );
    process.exit(2);
  }

  const isUrl = /^https?:\/\//i.test(opts.input);
  const absInput = isUrl ? opts.input : path.resolve(opts.input);
  if (!isUrl && !fs.existsSync(absInput)) {
    console.error(`Input HTML not found: ${absInput}`);
    process.exit(1);
  }

  const stem = isUrl ? 'webpage' : path.basename(absInput, path.extname(absInput));
  const outDir = opts.outDir
    ? path.resolve(opts.outDir)
    : (opts.out ? path.dirname(path.resolve(opts.out)) : path.join(isUrl ? process.cwd() : path.dirname(absInput), `${stem}_psd`));
  const outPsd = opts.out ? path.resolve(opts.out) : path.join(outDir, `${stem}.psd`);
  const layersDir = path.join(outDir, 'layers');
  fs.mkdirSync(layersDir, { recursive: true });

  const executablePath = findChromiumExecutable();
  if (!executablePath) {
    console.error('No local Chromium/Chrome executable found. Set CHROME_PATH or install Playwright Chromium.');
    process.exit(1);
  }

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: opts.width, height: opts.height || 900 },
      deviceScaleFactor: opts.dpr,
    });
    const page = await context.newPage();

    const targetUrl = isUrl ? absInput : pathToFileURL(absInput).href;
    await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 45000 }).catch(async () => {
      await page.goto(targetUrl, { waitUntil: 'load', timeout: 45000 });
    });

    await page.evaluate(async () => {
      try {
        await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 8000))]);
      } catch {}
      const imgs = Array.from(document.querySelectorAll('img'));
      await Promise.all(
        imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise((r) => {
                img.addEventListener('load', r, { once: true });
                img.addEventListener('error', r, { once: true });
                setTimeout(r, 4000);
              }),
        ),
      );
    });
    if (opts.waitMs > 0) await page.waitForTimeout(opts.waitMs);

    // Normalize animations/scrollbars and inspect full canvas geometry
    await page.addStyleTag({
      content: `
        *, *::before, *::after { animation: none !important; transition: none !important; }
        ::-webkit-scrollbar { display: none !important; }
        body.psd-bg-transparent, html.psd-bg-transparent { background: transparent !important; }
        .psd-hide-self { visibility: hidden !important; }
        /* Decoration pass: hide live text & extracted media while keeping cards/borders/shadows */
        body.psd-deco [data-psd-text] { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; }
        body.psd-deco [data-psd-text] * { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; }
        body.psd-deco [data-psd-media] { opacity: 0 !important; }
        /* Isolated text pass */
        body.psd-iso, body.psd-iso * {
          background: transparent !important;
          background-image: none !important;
          border-color: transparent !important;
          outline-color: transparent !important;
          box-shadow: none !important;
          color: transparent !important;
          -webkit-text-fill-color: transparent !important;
          text-shadow: none !important;
        }
        body.psd-iso *::before, body.psd-iso *::after { opacity: 0 !important; }
        body.psd-iso img, body.psd-iso svg, body.psd-iso canvas, body.psd-iso video { opacity: 0 !important; }
        /* Isolated media pass */
        body.psd-iso-media * { visibility: hidden !important; }
        body.psd-iso-media [data-psd-active-media="1"],
        body.psd-iso-media [data-psd-active-media="1"] * { visibility: visible !important; }
      `,
    });

    // Convert fixed elements to absolute so full-page captures don't overlap sections
    await page.evaluate(() => {
      document.querySelectorAll('*').forEach((el) => {
        const cs = getComputedStyle(el);
        if (cs.position === 'fixed') {
          el.style.position = 'absolute';
        }
      });
    });

    const geom = await page.evaluate(
      ({ selector, reqWidth, reqHeight }) => {
        if (selector) {
          const el = document.querySelector(selector);
          if (!el) throw new Error(`Selector not found: ${selector}`);
          const r = el.getBoundingClientRect();
          return {
            hasRootEl: true,
            x: Math.max(0, Math.round(r.x)),
            y: Math.max(0, Math.round(r.y)),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        }
        const docH = Math.max(
          document.body.scrollHeight,
          document.documentElement.scrollHeight,
          reqHeight || 0,
        );
        return {
          hasRootEl: false,
          x: 0,
          y: 0,
          width: reqWidth,
          height: reqHeight || docH,
        };
      },
      { selector: opts.selector, reqWidth: opts.width, reqHeight: opts.height },
    );

    // Resize viewport to exact full canvas height so all clip screenshots work reliably without scrolling quirks
    const vpWidth = Math.max(opts.width, geom.x + geom.width);
    const vpHeight = Math.min(16000, Math.max(geom.y + geom.height, opts.height || 900));
    await page.setViewportSize({ width: vpWidth, height: vpHeight });
    await page.waitForTimeout(150);

    // Re-measure after viewport resize
    const canvas = await page.evaluate(
      ({ selector, reqWidth, reqHeight }) => {
        if (selector) {
          const el = document.querySelector(selector);
          const r = el.getBoundingClientRect();
          return {
            x: Math.max(0, Math.round(r.x)),
            y: Math.max(0, Math.round(r.y)),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        }
        const docH = Math.max(
          document.body.scrollHeight,
          document.documentElement.scrollHeight,
          reqHeight || 0,
        );
        return { x: 0, y: 0, width: reqWidth, height: reqHeight || docH };
      },
      { selector: opts.selector, reqWidth: opts.width, reqHeight: opts.height },
    );

    const canvasClip = { x: canvas.x, y: canvas.y, width: canvas.width, height: canvas.height };

    // 1) Capture full composite preview
    const previewBuf = await page.screenshot({ type: 'png', clip: canvasClip, omitBackground: false });
    const previewPath = path.join(outDir, 'preview.png');
    fs.writeFileSync(previewPath, previewBuf);
    const previewDim = cropPngBuffer(previewBuf, -1); // full dimensions via PNG read
    const docW = Math.round(canvas.width * opts.dpr);
    const docH = Math.round(canvas.height * opts.dpr);
    console.log(`Canvas: ${docW}x${docH} px (CSS ${canvas.width}x${canvas.height}, DPR ${opts.dpr}, PPI ${opts.dpi})`);

    // 2) Discover semantic groups, media elements, and live text nodes inside the canvas
    const analysis = await page.evaluate(
      ({ selector, canvasRect, extractImages }) => {
        const root = selector ? document.querySelector(selector) : document.body;

        function isVisible(el) {
          if (!el || el.nodeType !== 1) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0.5 && r.height > 0.5;
        }

        function relRect(el) {
          const r = el.getBoundingClientRect();
          return {
            x: r.x - canvasRect.x,
            y: r.y - canvasRect.y,
            width: r.width,
            height: r.height,
          };
        }

        function inferGroupName(el, idx) {
          const explicit = el.getAttribute('data-psd-group') || el.getAttribute('data-layer');
          if (explicit) return explicit.trim();
          const aria = el.getAttribute('aria-label');
          if (aria) return `${String(idx + 1).padStart(2, '0')}_${aria.trim().slice(0, 24)}`;
          const tag = el.tagName.toLowerCase();
          if (el.id) return `${String(idx + 1).padStart(2, '0')}_${el.id.slice(0, 24)}`;
          const heading = el.querySelector('h1, h2, h3');
          if (heading && heading.innerText.trim()) {
            const snippet = heading.innerText.trim().replace(/\s+/g, ' ').slice(0, 18);
            const prefix = tag === 'section' || tag === 'div' ? 'Section' : tag[0].toUpperCase() + tag.slice(1);
            return `${String(idx + 1).padStart(2, '0')}_${prefix}_${snippet}`;
          }
          const map = { header: 'Header', nav: 'Navigation', main: 'Main', footer: 'Footer', aside: 'Sidebar', article: 'Article' };
          return `${String(idx + 1).padStart(2, '0')}_${map[tag] || 'Block'}`;
        }

        // Find explicit groups first
        let groupEls = [];
        const explicitAll = Array.from(root.querySelectorAll('[data-psd-group], [data-layer]')).filter(isVisible);
        if (explicitAll.length > 0) {
          groupEls = explicitAll.filter((el) => {
            let p = el.parentElement;
            while (p && p !== root) {
              if (p.hasAttribute('data-psd-group') || p.hasAttribute('data-layer')) return false;
              p = p.parentElement;
            }
            return true;
          });
        } else {
          // Unwrap single wrapper divs (#app, #root, .page, main) to reach semantic top-level sections
          let container = root;
          for (let depth = 0; depth < 4; depth++) {
            const kids = Array.from(container.children).filter(
              (c) => isVisible(c) && !['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT'].includes(c.tagName),
            );
            if (kids.length === 1 && ['DIV', 'MAIN', 'SECTION'].includes(kids[0].tagName)) {
              const innerKids = Array.from(kids[0].children).filter(
                (c) => isVisible(c) && !['SCRIPT', 'STYLE'].includes(c.tagName),
              );
              if (innerKids.length > 1) {
                container = kids[0];
                continue;
              }
            }
            break;
          }
          const rawKids = Array.from(container.children).filter(
            (c) => isVisible(c) && !['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT'].includes(c.tagName),
          );
          // Expand <main> into its direct visible children if <main> holds multiple sections
          for (const kid of rawKids) {
            if (kid.tagName === 'MAIN') {
              const mainSections = Array.from(kid.children).filter(
                (c) => isVisible(c) && !['SCRIPT', 'STYLE'].includes(c.tagName),
              );
              if (mainSections.length > 0) {
                groupEls.push(...mainSections);
                continue;
              }
            }
            groupEls.push(kid);
          }
        }

        if (groupEls.length === 0) groupEls = [root];

        const groups = [];
        let gidCounter = 0;
        let midCounter = 0;
        let tidCounter = 0;

        const INLINE_TAGS = new Set(['SPAN', 'STRONG', 'B', 'EM', 'I', 'SMALL', 'MARK', 'BR', 'CODE', 'SUB', 'SUP']);

        function hasDistinctBoxStyle(el) {
          const cs = getComputedStyle(el);
          const bg = cs.backgroundColor;
          const hasBg = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
          const hasBgImg = cs.backgroundImage && cs.backgroundImage !== 'none';
          const bw =
            parseFloat(cs.borderTopWidth) +
            parseFloat(cs.borderRightWidth) +
            parseFloat(cs.borderBottomWidth) +
            parseFloat(cs.borderLeftWidth);
          return hasBg || hasBgImg || bw > 0 || (cs.boxShadow && cs.boxShadow !== 'none');
        }

        function isGradientText(el) {
          const cs = getComputedStyle(el);
          const clip = cs.webkitBackgroundClip || cs.backgroundClip || '';
          return clip.includes('text') && (cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)' || cs.color === 'rgba(0, 0, 0, 0)');
        }

        function isLeafOrUnifiedText(el) {
          if (!isVisible(el)) return false;
          if (['SCRIPT', 'STYLE', 'SVG', 'PATH', 'IMG', 'CANVAS', 'VIDEO', 'INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) {
            return false;
          }
          if (el.closest('svg')) return false;
          if (el.hasAttribute('data-psd-deco') || el.classList.contains('ghost') || el.classList.contains('dot')) {
            return false;
          }
          const txt = (el.innerText || '').trim();
          if (!txt) return false;
          if (isGradientText(el)) return false;

          if (el.childElementCount === 0) return true;

          // Allow unified paragraph/heading if all descendants are simple inline styling with same color & no box badges
          const parentColor = getComputedStyle(el).color;
          const parentSize = getComputedStyle(el).fontSize;
          const allChildren = Array.from(el.querySelectorAll('*'));
          for (const child of allChildren) {
            if (!INLINE_TAGS.has(child.tagName)) return false;
            if (child.tagName === 'BR') continue;
            if (hasDistinctBoxStyle(child)) return false;
            const ccs = getComputedStyle(child);
            if (ccs.color !== parentColor || ccs.fontSize !== parentSize) return false;
          }
          return true;
        }

        for (const gEl of groupEls) {
          const gid = String(gidCounter++);
          gEl.setAttribute('data-psd-gid', gid);
          const gName = inferGroupName(gEl, Number(gid));
          const gRect = relRect(gEl);

          // Media items inside group
          const mediaItems = [];
          if (extractImages) {
            const mediaEls = Array.from(gEl.querySelectorAll('img, svg, canvas')).filter((mEl) => {
              if (!isVisible(mEl)) return false;
              if (mEl.hasAttribute('data-psd-deco')) return false;
              if (mEl.parentElement && mEl.parentElement.closest('svg')) return false;
              const r = mEl.getBoundingClientRect();
              if (mEl.tagName.toLowerCase() === 'svg' && (r.width < 18 || r.height < 18)) return false;
              if (r.width < 8 || r.height < 8) return false;
              return true;
            });

            for (const mEl of mediaEls) {
              const mid = String(midCounter++);
              mEl.setAttribute('data-psd-media', mid);
              const alt = mEl.getAttribute('alt') || mEl.getAttribute('aria-label') || mEl.getAttribute('data-psd-name') || '';
              const tag = mEl.tagName.toLowerCase();
              mediaItems.push({
                id: mid,
                name: alt ? `${tag}_${alt.slice(0, 24)}` : `${tag}_${Number(mid) + 1}`,
                rect: relRect(mEl),
              });
            }
          }

          // Text items inside group
          const textItems = [];
          const pickedSet = new Set();
          const allEls = [gEl, ...Array.from(gEl.querySelectorAll('*'))];
          for (const el of allEls) {
            let insidePicked = false;
            let p = el.parentElement;
            while (p && p !== gEl.parentElement) {
              if (pickedSet.has(p)) {
                insidePicked = true;
                break;
              }
              p = p.parentElement;
            }
            if (insidePicked) continue;
            if (!isLeafOrUnifiedText(el)) continue;

            pickedSet.add(el);
            const tid = String(tidCounter++);
            el.setAttribute('data-psd-text', tid);

            const cs = getComputedStyle(el);
            const r = relRect(el);
            const rawText = (el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').trim();
            if (!rawText) continue;

            // Accumulate rotation angle & nearest rotated ancestor pivot
            let angle = 0;
            let pivotEl = null;
            let cur = el;
            while (cur && cur !== root && cur !== document.body) {
              const tr = getComputedStyle(cur).transform;
              if (tr && tr !== 'none') {
                const m = new DOMMatrix(tr);
                const a = (Math.atan2(m.b, m.a) * 180) / Math.PI;
                angle += a;
                if (!pivotEl && Math.abs(a) > 0.01) pivotEl = cur;
              }
              cur = cur.parentElement;
            }
            let pivotX = null;
            let pivotY = null;
            if (pivotEl) {
              const pr = relRect(pivotEl);
              pivotX = pr.x + pr.width / 2;
              pivotY = pr.y + pr.height / 2;
            }

            const ta = cs.textAlign;
            const justification = ta === 'center' ? 'center' : (ta === 'right' || ta === 'end' ? 'right' : 'left');
            const fontSize = parseFloat(cs.fontSize) || 14;
            const lineHeight = parseFloat(cs.lineHeight);
            const letterSpacing = parseFloat(cs.letterSpacing) || 0;

            textItems.push({
              id: tid,
              text: rawText,
              name: `T_${rawText.replace(/\s+/g, ' ').slice(0, 26)}`,
              rect: r,
              fontFamily: cs.fontFamily,
              fontSize,
              fontWeight: parseInt(cs.fontWeight, 10) || (cs.fontWeight === 'bold' ? 700 : 400),
              fontStyle: cs.fontStyle,
              color: cs.color,
              justification,
              letterSpacing,
              lineHeight: Number.isFinite(lineHeight) ? lineHeight : null,
              angle,
              pivotX,
              pivotY,
              ow: el.offsetWidth,
              oh: el.offsetHeight,
            });
          }

          groups.push({
            id: gid,
            name: gName,
            rect: gRect,
            mediaItems,
            textItems,
          });
        }

        return { groups };
      },
      { selector: opts.selector, canvasRect: canvas, extractImages: opts.extractImages },
    );

    console.log(
      `Discovered ${analysis.groups.length} group(s), ` +
        `${analysis.groups.reduce((s, g) => s + g.mediaItems.length, 0)} media item(s), ` +
        `${analysis.groups.reduce((s, g) => s + g.textItems.length, 0)} live text node(s).`,
    );

    // Helpers to toggle group visibility
    const hideAllGroups = async () => {
      await page.evaluate(() => {
        document.querySelectorAll('[data-psd-gid]').forEach((el) => {
          el.classList.add('psd-hide-self');
        });
      });
    };
    const showOnlyGroup = async (gid) => {
      await page.evaluate((id) => {
        document.querySelectorAll('[data-psd-gid]').forEach((el) => {
          if (el.getAttribute('data-psd-gid') === id) el.classList.remove('psd-hide-self');
          else el.classList.add('psd-hide-self');
        });
      }, gid);
    };
    const showAllGroups = async () => {
      await page.evaluate(() => {
        document.querySelectorAll('[data-psd-gid]').forEach((el) => {
          el.classList.remove('psd-hide-self');
        });
      });
    };

    let fileSeq = 1;
    const saveCroppedPng = (tag, pngBuf, clipOriginCssX, clipOriginCssY) => {
      const cropped = cropPngBuffer(pngBuf, 0);
      if (!cropped) return null;
      const fname = `${String(fileSeq++).padStart(3, '0')}_${slug(tag)}.png`;
      const rel = path.join('layers', fname);
      writePngFile(path.join(outDir, rel), cropped.width, cropped.height, cropped.data);
      const absLeft = Math.round(clipOriginCssX * opts.dpr) + cropped.left;
      const absTop = Math.round(clipOriginCssY * opts.dpr) + cropped.top;
      return { file: rel, left: absLeft, top: absTop, width: cropped.width, height: cropped.height };
    };

    // 3) Capture Page Background (all groups hidden, keeping root background)
    await hideAllGroups();
    const bgBuf = await page.screenshot({ type: 'png', clip: canvasClip, omitBackground: false });
    const bgRel = path.join('layers', '000_page_background.png');
    fs.writeFileSync(path.join(outDir, bgRel), bgBuf);

    // Switch page background to transparent for per-group and per-element layers
    await page.evaluate((sel) => {
      document.documentElement.classList.add('psd-bg-transparent');
      document.body.classList.add('psd-bg-transparent');
      if (sel) {
        const root = document.querySelector(sel);
        if (root) {
          root.dataset.origBg = root.style.background || '';
          root.style.background = 'transparent';
        }
      }
    }, opts.selector);

    // 4) Build layers per group (stored top-to-bottom for manifest)
    const topDownGroups = [];

    // Reverse DOM order? In visual stack, later DOM sections appear below or above depending on z-index;
    // putting first section (Header) at top of Photoshop layer panel is standard for web designers.
    for (const g of analysis.groups) {
      const groupChildrenTopDown = [];

      // 4a) Live text layers (top inside group)
      await showOnlyGroup(g.id);
      await page.evaluate(() => {
        document.body.classList.remove('psd-deco', 'psd-iso-media');
        document.body.classList.add('psd-iso');
      });

      for (const t of g.textItems) {
        const tClip = clampClip(
          { x: canvas.x + t.rect.x, y: canvas.y + t.rect.y, width: t.rect.width, height: t.rect.height },
          canvas.x + canvas.width,
          canvas.y + canvas.height,
          4,
        );
        if (!tClip) continue;

        await page.evaluate(({ tid, color }) => {
          document.querySelectorAll('[data-psd-active-text="1"]').forEach((x) => {
            x.removeAttribute('data-psd-active-text');
            x.style.removeProperty('color');
            x.style.removeProperty('-webkit-text-fill-color');
            x.querySelectorAll('*').forEach((c) => {
              c.style.removeProperty('color');
              c.style.removeProperty('-webkit-text-fill-color');
            });
          });
          const el = document.querySelector(`[data-psd-text="${tid}"]`);
          if (!el) return;
          el.setAttribute('data-psd-active-text', '1');
          el.style.setProperty('color', color, 'important');
          el.style.setProperty('-webkit-text-fill-color', color, 'important');
          el.querySelectorAll('*').forEach((c) => {
            c.style.setProperty('color', color, 'important');
            c.style.setProperty('-webkit-text-fill-color', color, 'important');
          });
        }, { tid: t.id, color: t.color });

        const tBuf = await page.screenshot({ type: 'png', clip: tClip, omitBackground: true });
        const saved = saveCroppedPng(`${g.name}_${t.name}`, tBuf, tClip.x - canvas.x, tClip.y - canvas.y);
        if (!saved) continue;

        const hasCjk = /[\u4e00-\u9fff]/.test(t.text);
        const col = parseCssColor(t.color);
        const tracking = t.fontSize > 0 ? Math.round((t.letterSpacing / t.fontSize) * 1000) : 0;

        groupChildrenTopDown.push({
          name: t.name,
          file: saved.file,
          preCropped: true,
          left: saved.left,
          top: saved.top,
          visible: true,
          opacity: 1,
          text: {
            text: t.text,
            left: Math.round(t.rect.x * opts.dpr),
            top: Math.round(t.rect.y * opts.dpr),
            width: Math.round(t.rect.width * opts.dpr),
            height: Math.round(t.rect.height * opts.dpr),
            pixelFontSize: t.fontSize * opts.dpr,
            psFont: toPsFontName(t.fontFamily, t.fontWeight, hasCjk),
            color: [col.r, col.g, col.b],
            justification: t.justification,
            tracking,
            leadingPx: t.lineHeight ? t.lineHeight * opts.dpr : null,
            fauxItalic: t.fontStyle === 'italic' || t.fontStyle === 'oblique',
            angle: t.angle || 0,
            pivotX: t.pivotX != null ? t.pivotX * opts.dpr : null,
            pivotY: t.pivotY != null ? t.pivotY * opts.dpr : null,
            unrotatedWidth: t.ow ? t.ow * opts.dpr : null,
            unrotatedHeight: t.oh ? t.oh * opts.dpr : null,
            shapeType: 'box',
          },
        });
      }

      // Reset inline color overrides
      await page.evaluate(() => {
        document.querySelectorAll('[data-psd-active-text="1"]').forEach((x) => {
          x.removeAttribute('data-psd-active-text');
          x.style.removeProperty('color');
          x.style.removeProperty('-webkit-text-fill-color');
          x.querySelectorAll('*').forEach((c) => {
            c.style.removeProperty('color');
            c.style.removeProperty('-webkit-text-fill-color');
          });
        });
        document.body.classList.remove('psd-iso');
      });

      // 4b) Media layers (middle inside group)
      if (g.mediaItems.length > 0) {
        await page.evaluate(() => document.body.classList.add('psd-iso-media'));
        for (const m of g.mediaItems) {
          const mClip = clampClip(
            { x: canvas.x + m.rect.x, y: canvas.y + m.rect.y, width: m.rect.width, height: m.rect.height },
            canvas.x + canvas.width,
            canvas.y + canvas.height,
            4,
          );
          if (!mClip) continue;

          await page.evaluate((mid) => {
            document.querySelectorAll('[data-psd-active-media="1"]').forEach((el) => {
              el.removeAttribute('data-psd-active-media');
            });
            const el = document.querySelector(`[data-psd-media="${mid}"]`);
            if (el) el.setAttribute('data-psd-active-media', '1');
          }, m.id);

          const mBuf = await page.screenshot({ type: 'png', clip: mClip, omitBackground: true });
          const saved = saveCroppedPng(`${g.name}_${m.name}`, mBuf, mClip.x - canvas.x, mClip.y - canvas.y);
          if (!saved) continue;

          groupChildrenTopDown.push({
            name: m.name,
            file: saved.file,
            preCropped: true,
            left: saved.left,
            top: saved.top,
            visible: true,
            opacity: 1,
          });
        }
        await page.evaluate(() => {
          document.querySelectorAll('[data-psd-active-media="1"]').forEach((el) => {
            el.removeAttribute('data-psd-active-media');
          });
          document.body.classList.remove('psd-iso-media');
        });
      }

      // 4c) Section decoration / card plate layer (bottom inside group)
      await page.evaluate(() => document.body.classList.add('psd-deco'));
      const gClip = clampClip(
        { x: canvas.x + g.rect.x, y: canvas.y + g.rect.y, width: g.rect.width, height: g.rect.height },
        canvas.x + canvas.width,
        canvas.y + canvas.height,
        opts.shadowPad,
      );
      if (gClip) {
        const dBuf = await page.screenshot({ type: 'png', clip: gClip, omitBackground: true });
        const saved = saveCroppedPng(`${g.name}_plate`, dBuf, gClip.x - canvas.x, gClip.y - canvas.y);
        if (saved) {
          groupChildrenTopDown.push({
            name: `${g.name}_装饰底板`,
            file: saved.file,
            preCropped: true,
            left: saved.left,
            top: saved.top,
            visible: true,
            opacity: 1,
          });
        }
      }
      await page.evaluate(() => document.body.classList.remove('psd-deco'));

      if (groupChildrenTopDown.length > 0) {
        if (opts.flatGroups) {
          topDownGroups.push(...groupChildrenTopDown);
        } else {
          topDownGroups.push({
            type: 'group',
            name: g.name,
            opened: true,
            visible: true,
            children: groupChildrenTopDown,
          });
        }
      }
    }

    await showAllGroups();

    // Assemble manifest in top-to-bottom visual Photoshop panel order
    const manifest = {
      mode: 'html-to-psd',
      source: opts.input,
      width: docW,
      height: docH,
      ppi: opts.dpi,
      dpr: opts.dpr,
      preview: 'preview.png',
      layers: [
        {
          name: 'reference_hidden (原页对齐参考)',
          file: 'preview.png',
          visible: false,
          opacity: 0.35,
          preCropped: true,
          left: 0,
          top: 0,
        },
        ...topDownGroups,
        {
          name: 'Page_Background (页面底色)',
          file: bgRel,
          visible: true,
          opacity: 1,
          preCropped: true,
          left: 0,
          top: 0,
        },
      ],
    };

    const manifestPath = path.join(outDir, 'layer_manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const report = writePsdFromManifest(manifest, outDir, outPsd);
    console.log(`\nPSD generated: ${report.file} (${(report.bytes / 1024 / 1024).toFixed(2)} MB)`);
    console.log(
      `Verified: ${report.width}x${report.height} @ ${report.ppi} PPI | ` +
        `Groups: ${report.groups} | Layers: ${report.totalLayers} | Text: ${report.textLayers} | Hidden: ${report.hiddenLayers}`,
    );
    if (report.badTextTransforms > 0) {
      console.warn(`WARNING: ${report.badTextTransforms} text layer(s) transform mismatch!`);
    }
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
