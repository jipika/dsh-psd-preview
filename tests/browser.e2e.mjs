#!/usr/bin/env node
/**
 * Real Chromium E2E test for dsh-psd-preview/lib/client.js.
 *
 * Verifies:
 * - Both `sidebar.right.tab.document` and `sidebar.right.tab.document.action` slots
 * - DSH-styled viewport, floating bottom zoom dock & preset menu, backdrop toggle
 * - Layer drawer with thumbnails, search filter, Alt+Click Solo, hover bounding-box
 *   highlight, selected layer inspector & text copy, reset to composite
 * - No-composite PSD automatic fallback, malformed PSD error, HTTP 413 handling
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const HOME = os.homedir()
const require = createRequire(import.meta.url)

const SKILL_NM = process.env.AG_PSD_NODE_MODULES || path.join(HOME, '.dsh/skills/design-to-psd/node_modules')
const CMD_NM = process.env.ESBUILD_NODE_MODULES || path.join(HOME, '.dsh/local-plugins/dsh-commandcode-go/node_modules')

const { writePsdBuffer } = require(path.join(SKILL_NM, 'ag-psd'))
const { chromium } = require(path.join(SKILL_NM, 'playwright-core'))
const esbuild = require(path.join(CMD_NM, 'esbuild'))

const REACT_NODE_MODULES = CMD_NM
const CHROMIUM_EXEC =
  process.env.CHROMIUM_EXEC ||
  path.join(HOME, 'Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell')

function solidImageData(width, height, r, g, b, a = 255) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r
    data[i + 1] = g
    data[i + 2] = b
    data[i + 3] = a
  }
  return { width, height, data }
}

function makeCompositeImageData(width, height) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      if (x < width / 2) {
        data[idx] = 230
        data[idx + 1] = 40
        data[idx + 2] = 40
        data[idx + 3] = 255
      } else {
        data[idx] = 20
        data[idx + 1] = 90
        data[idx + 2] = 220
        data[idx + 3] = 255
      }
    }
  }
  return { width, height, data }
}

function buildFixtures() {
  const layeredPsd = writePsdBuffer(
    {
      width: 480,
      height: 300,
      channels: 3,
      bitsPerChannel: 8,
      colorMode: 3,
      imageData: makeCompositeImageData(480, 300),
      children: [
        {
          name: 'Background',
          left: 0,
          top: 0,
          right: 480,
          bottom: 300,
          opacity: 1,
          imageData: solidImageData(480, 300, 20, 90, 220),
        },
        {
          name: 'Header',
          opened: true,
          opacity: 1,
          children: [
            {
              name: 'RedBadge',
              left: 0,
              top: 0,
              right: 240,
              bottom: 300,
              opacity: 1,
              imageData: solidImageData(240, 300, 230, 40, 40),
            },
            {
              name: 'HiddenGreen',
              left: 240,
              top: 0,
              right: 480,
              bottom: 300,
              opacity: 1,
              hidden: true,
              imageData: solidImageData(240, 300, 30, 200, 80),
            },
            {
              name: 'TitleText',
              left: 24,
              top: 28,
              right: 210,
              bottom: 84,
              opacity: 1,
              text: { text: '你好 PSD 预览' },
            },
          ],
        },
      ],
    },
    { useImageData: true }
  )

  const noCompositePsd = writePsdBuffer(
    {
      width: 100,
      height: 100,
      channels: 3,
      bitsPerChannel: 8,
      colorMode: 3,
      children: [
        {
          name: 'OnlyLayer',
          left: 0,
          top: 0,
          right: 100,
          bottom: 100,
          opacity: 1,
          imageData: solidImageData(100, 100, 30, 200, 80),
        },
      ],
    },
    { useImageData: true }
  )

  return {
    layeredPsd,
    noCompositePsd,
    brokenPsd: Buffer.from('not-a-valid-psd-file'),
  }
}

async function buildReactHarnessBundle() {
  const res = await esbuild.build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        window.__TEST_REACT__ = React;
        window.__TEST_CREATE_ROOT__ = createRoot;
      `,
      resolveDir: ROOT,
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    nodePaths: [REACT_NODE_MODULES],
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  return res.outputFiles[0].text
}

function assertColorNear(actual, expected, label) {
  for (let i = 0; i < 4; i++) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= 6,
      `${label}: channel ${i} expected ~${expected[i]}, got ${actual[i]} (full=${JSON.stringify(actual)})`
    )
  }
}

async function main() {
  const fixtures = buildFixtures()
  const reactBundle = await buildReactHarnessBundle()
  const clientBundle = fs.readFileSync(path.join(ROOT, 'lib/client.js'), 'utf8')
  const screenshotPath = process.env.PSD_SCREENSHOT_PATH || ''

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html style="color-scheme: dark;">
<head>
<meta charset="utf-8">
<style>
:root {
  --dsw-alias-bg-document-preview: #141518;
  --dsw-alias-bg-layer-1: #1c1d22;
  --dsw-alias-bg-layer-2: #24262d;
  --dsw-alias-label-primary: #eceef2;
  --dsw-alias-label-secondary: #9aa0ab;
  --dsw-alias-label-tertiary: #6e7582;
  --dsw-alias-border-l1: rgba(255,255,255,0.08);
  --dsw-alias-border-l2: rgba(255,255,255,0.12);
  --dsw-alias-border-l3: rgba(255,255,255,0.16);
  --dsw-alias-interactive-bg-hover: rgba(255,255,255,0.08);
  --dsw-alias-interactive-bg-hover-accent: rgba(77,107,254,0.22);
  --dsw-alias-brand-primary: #4d6bfe;
  --dsw-radius-sm: 6px;
  --dsw-radius-md: 8px;
  --dsw-radius-lg: 12px;
  --dsw-font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  --dsw-font-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
}
html, body { margin: 0; width: 100%; height: 100%; background: #141518; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); }
#shell { display: flex; flex-direction: column; width: 100%; height: 100%; }
#hdr { display: flex; align-items: center; justify-content: space-between; height: 38px; padding: 0 12px; border-bottom: 0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-1); font-size: 13px; }
#body { flex: 1 1 auto; min-height: 0; }
</style>
</head>
<body>
<div id="shell">
  <div id="hdr">
    <span id="hdr-title">layered.psd</span>
    <span id="hdr-actions"></span>
  </div>
  <div id="body"></div>
</div>
<script src="/react.js"></script>
<script>
window.__LOADED_MODS__ = {};
window.__ModuleLoader__ = {
  load({ id, factory }) {
    window.__LOADED_MODS__[id] = factory((name) => {
      if (name === 'react') return window.__TEST_REACT__;
      throw new Error('Unexpected require: ' + name);
    });
  }
};
</script>
<script src="/client.js"></script>
</body>
</html>`)
      return
    }
    if (url.pathname === '/react.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(reactBundle)
      return
    }
    if (url.pathname === '/client.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(clientBundle)
      return
    }
    if (url.pathname === '/api/psd-preview.file') {
      const p = url.searchParams.get('path')
      if (p === '/layered.psd') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-dsh-file-version': 'ver-layered',
          'x-dsh-file-size': String(fixtures.layeredPsd.length),
        })
        res.end(fixtures.layeredPsd)
        return
      }
      if (p === '/no-composite.psd') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-dsh-file-version': 'ver-nocomp',
          'x-dsh-file-size': String(fixtures.noCompositePsd.length),
        })
        res.end(fixtures.noCompositePsd)
        return
      }
      if (p === '/broken.psd') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-dsh-file-version': 'ver-broken',
          'x-dsh-file-size': String(fixtures.brokenPsd.length),
        })
        res.end(fixtures.brokenPsd)
        return
      }
      if (p === '/huge.psd') {
        res.writeHead(413, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'too-large', size: 300 * 1024 * 1024, limit: 256 * 1024 * 1024 }))
        return
      }
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const browser = await chromium.launch({ executablePath: CHROMIUM_EXEC, headless: true })
  const page = await browser.newPage({ viewport: { width: 880, height: 560 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(String(err)))

  try {
    await page.goto(baseUrl, { waitUntil: 'load' })

    const regInfo = await page.evaluate(() => {
      const mod = window.__LOADED_MODS__['dsh-psd-preview']
      if (!mod) throw new Error('dsh-psd-preview did not register on __ModuleLoader__')

      const dicts = {}
      let previewDef = null
      const slots = {}

      const ctx = {
        effect(fn) {
          fn()
        },
        locale: {
          register(ns, map) {
            dicts[ns] = map
            return () => {}
          },
          bind(ns) {
            return (key, vars) => {
              let str = dicts[ns]?.zh?.[key] ?? key
              if (vars) {
                for (const [k, v] of Object.entries(vars)) str = str.replace(`{${k}}`, String(v))
              }
              return str
            }
          },
        },
        documentPreviews: {
          register(def) {
            previewDef = def
            return () => {}
          },
        },
        slots: {
          inject(_name, fn) {
            fn()
            return () => {}
          },
          register(meta, Comp) {
            slots[meta.name] = { meta, Comp }
            return () => {}
          },
        },
      }

      mod.apply(ctx)
      const bodyRoot = window.__TEST_CREATE_ROOT__(document.getElementById('body'))
      const hdrRoot = window.__TEST_CREATE_ROOT__(document.getElementById('hdr-actions'))
      const abortCtrl = new AbortController()
      const useTabInfo = () => ({ tab: { id: 'tab-1', signal: abortCtrl.signal } })

      window.__EVENTS__ = []
      window.__MOUNT_PSD__ = (filePath, revision = 1) => {
        document.getElementById('hdr-title').textContent = filePath.replace(/^\//, '')
        const t = ctx.locale.bind('sidebarPsd')
        const request = {
          kind: 'renderer',
          revision,
          loaded: (ver) => window.__EVENTS__.push({ type: 'loaded', ver }),
          failed: () => window.__EVENTS__.push({ type: 'failed' }),
          reload: () => window.__EVENTS__.push({ type: 'reload' }),
        }
        hdrRoot.render(
          window.__TEST_REACT__.createElement(slots['sidebar.right.tab.document.action'].Comp, {
            content: request,
            useTabInfo,
            t,
          })
        )
        bodyRoot.render(
          window.__TEST_REACT__.createElement(slots['sidebar.right.tab.document'].Comp, {
            content: request,
            resourceAddress: `dsh-resource://file/session/sess-1/${filePath}`,
            useTabInfo,
            t,
          })
        )
      }

      return {
        inject: mod.inject,
        extensions: previewDef.extensions,
        slotNames: Object.keys(slots).sort(),
      }
    })

    assert.deepEqual(regInfo.inject, ['documentPreviews', 'slots', 'locale'])
    assert.deepEqual(regInfo.extensions, ['psd', 'psb'])
    assert.deepEqual(regInfo.slotNames, ['sidebar.right.tab.document', 'sidebar.right.tab.document.action'])

    // Case 1: layered.psd
    await page.evaluate(() => window.__MOUNT_PSD__('/layered.psd', 1))
    await page.waitForSelector('[data-psd-preview="ready"]')
    await page.waitForSelector('[data-psd-header-action="layers"]')

    const initialSample = await page.evaluate(() => {
      const canvas = document.querySelector('canvas[data-psd-canvas="true"]')
      const ctx = canvas.getContext('2d')
      return {
        w: canvas.width,
        h: canvas.height,
        leftPx: Array.from(ctx.getImageData(100, 150, 1, 1).data),
        rightPx: Array.from(ctx.getImageData(360, 150, 1, 1).data),
        text: document.body.innerText,
        events: window.__EVENTS__.slice(),
      }
    })
    assert.equal(initialSample.w, 480)
    assert.equal(initialSample.h, 300)
    assertColorNear(initialSample.leftPx, [230, 40, 40, 255], 'initial composite left')
    assertColorNear(initialSample.rightPx, [20, 90, 220, 255], 'initial composite right')
    assert.ok(initialSample.text.includes('合成原图'))
    assert.ok(initialSample.events.some((e) => e.type === 'loaded' && e.ver === 'ver-layered'))

    // Open layers drawer via NATIVE HEADER ACTION button!
    await page.click('[data-psd-header-action="layers"]')
    await page.waitForSelector('[data-psd-layers="open"]')

    // Click TitleText layer -> verifies inspector panel with text content
    await page.click('[data-layer-id="1.2"]')
    await page.waitForSelector('[data-psd-inspector="1.2"]')
    const inspText = await page.textContent('[data-psd-inspector="1.2"]')
    assert.ok(inspText.includes('你好 PSD 预览'))

    // Hover RedBadge layer -> verifies Figma-style bounding-box highlight on canvas
    await page.hover('[data-layer-id="1.0"]')
    await page.waitForSelector('[data-psd-highlight="1.0"]')

    // Optional screenshot capture for visual review
    if (screenshotPath) {
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true })
      await page.screenshot({ path: screenshotPath })
    }

    // Search filter
    await page.fill('[data-psd-layer-search="true"]', 'Green')
    const filteredIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-layer-id]')).map((el) => el.getAttribute('data-layer-id'))
    )
    assert.deepEqual(filteredIds, ['1', '1.1'])
    await page.fill('[data-psd-layer-search="true"]', '')

    // Hide RedBadge (id=1.0) -> left becomes blue
    await page.click('[data-layer-id="1.0"] .dsh-psd-eye-btn')
    await page.waitForFunction(() => document.body.innerText.includes('图层合成'))
    const afterHideRed = await page.evaluate(() => {
      const ctx = document.querySelector('canvas[data-psd-canvas="true"]').getContext('2d')
      return Array.from(ctx.getImageData(100, 150, 1, 1).data)
    })
    assertColorNear(afterHideRed, [20, 90, 220, 255], 'after hiding RedBadge')

    // Alt+Click Solo on HiddenGreen (id=1.1) -> right turns green, left transparent
    await page.click('[data-layer-id="1.1"] .dsh-psd-eye-btn', { modifiers: ['Alt'] })
    await page.waitForTimeout(40)
    const afterSoloGreen = await page.evaluate(() => {
      const ctx = document.querySelector('canvas[data-psd-canvas="true"]').getContext('2d')
      return {
        leftPx: Array.from(ctx.getImageData(100, 150, 1, 1).data),
        rightPx: Array.from(ctx.getImageData(360, 150, 1, 1).data),
      }
    })
    assertColorNear(afterSoloGreen.leftPx, [0, 0, 0, 0], 'solo green left transparent')
    assertColorNear(afterSoloGreen.rightPx, [30, 200, 80, 255], 'solo green right')

    // Reset layers -> back to composite
    await page.click('button[data-action="reset-layers"]')
    await page.waitForFunction(() => document.body.innerText.includes('合成原图'))

    // Zoom preset menu + backdrop switch + keyboard shortcut L
    await page.click('button[data-action="zoom-menu"]')
    await page.waitForSelector('[data-psd-zoom-menu="open"]')
    await page.click('button[data-action="zoom-fit"]')
    await page.click('button[data-action="bg-cycle"]')
    await page.focus('.dsh-psd-root')
    await page.keyboard.press('l')
    await page.waitForFunction(() => !document.querySelector('[data-psd-layers="open"]'))

    // Case 2: No-composite PSD auto fallback
    await page.evaluate(() => window.__MOUNT_PSD__('/no-composite.psd', 2))
    await page.waitForFunction(() => document.querySelector('[data-psd-file="no-composite.psd"]'))
    const noCompPx = await page.evaluate(() => {
      const ctx = document.querySelector('canvas[data-psd-canvas="true"]').getContext('2d')
      return Array.from(ctx.getImageData(50, 50, 1, 1).data)
    })
    assertColorNear(noCompPx, [30, 200, 80, 255], 'no-composite fallback pixel')

    // Case 3: Broken PSD
    await page.evaluate(() => window.__MOUNT_PSD__('/broken.psd', 3))
    await page.waitForSelector('[data-psd-status="error"]')

    // Case 4: HTTP 413
    await page.evaluate(() => window.__MOUNT_PSD__('/huge.psd', 4))
    await page.waitForFunction(() => document.querySelector('[data-psd-status="error"]')?.textContent?.includes('256.0 MB'))

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
    console.log('✔ browser E2E passed (DSH header actions, floating zoom dock, search, Alt+Solo, inspector highlight, fallback & errors)')
  } finally {
    await browser.close()
    server.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
