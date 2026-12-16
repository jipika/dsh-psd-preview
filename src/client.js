/**
 * dsh-psd-preview — browser half.
 *
 * Native-feeling PSD/PSB previewer for DeepSeek Harness right sidebar:
 * - Contributes native 28x28 header actions (`sidebar.right.tab.document.action`)
 *   for toggling the Layers drawer and exporting the current view as PNG.
 * - Canvas-first viewport using DSH `--dsw-alias-*` tokens and a floating
 *   ZoomControls-style bottom pill dock (with preset menu, backdrop switch,
 *   composite/layer mode switch, and layers trigger).
 * - Cursor-anchored pinch / Ctrl+Wheel zoom, double-click Fit <-> 100%,
 *   drag-to-pan, keyboard shortcuts (0 / 1 / + / - / L / B / R),
 *   layer mini-thumbnails, search, Alt+Click Solo, and hover bounding-box
 *   inspection on the canvas.
 */
import React from 'react'
import { createReader, readPsd } from 'ag-psd/dist/psdReader.js'
import {
  buildLayerTree,
  colorModeLabel,
  collectInitialVisibility,
  compositePsdLayers,
  countLayers,
  filterLayerTree,
  findNodeById,
  isBlankComposite,
  isVisibilityModified,
  soloLayerVisibility,
} from './compositor.js'

const h = React.createElement

const NS = 'sidebarPsd'
const PSD_BODY_ID = 'dsh-psd-preview/psd'
const PSD_EXTENSIONS = ['psd', 'psb']
const FILE_ROUTE = 'api/psd-preview.file'
const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'
const STYLE_ELEMENT_ID = 'dsh-psd-preview-styles'
const MAX_DISPLAY_PIXELS = 64_000_000
const MIN_ZOOM = 0.1
const MAX_ZOOM = 8
const ZOOM_PRESETS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4]

const zh = {
  title: 'PSD 预览',
  loading: '正在解析 PSD…',
  failed: '无法解析这个 PSD 文件。',
  tooLarge: '文件体积超过预览上限（{limit}），建议用外部设计软件打开。',
  notFound: '找不到这个 PSD 文件。',
  emptyCanvas: '此 PSD 未包含可显示的像素内容。',
  layers: '图层',
  noLayers: '无独立图层（仅合成图）',
  noMatch: '没有匹配的图层',
  searchLayers: '筛选图层或文字…',
  fit: '适应视图',
  fitShort: '适应',
  actualSize: '实际大小 (100%)',
  resetLayers: '恢复原图',
  compositeMode: '合成原图',
  layerMode: '图层合成',
  bgChecker: '棋盘透明底',
  bgDark: '深色画板底',
  bgLight: '浅色画板底',
  copyText: '复制文字',
  copied: '已复制',
  exportPng: '导出当前视图为 PNG',
  exported: '已导出 PNG',
  soloHint: '点击切换显隐 · Option/Alt+点击 独显此层',
  toggleLayersTip: '切换图层面板 (L)',
  zoomInTip: '放大 (+)',
  zoomOutTip: '缩小 (-)',
  zoomMenuTip: '缩放比例（双击画布切换适应/100%）',
  modeTip: '点击在「合成原图」与「图层实时合成」间切换',
  boundsLabel: '位置与尺寸',
  blendLabel: '混合',
  opacityLabel: '不透明度',
  textLabel: '文字内容',
}

const en = {
  title: 'PSD Preview',
  loading: 'Decoding PSD…',
  failed: 'Failed to decode this PSD file.',
  tooLarge: 'File exceeds preview limit ({limit}). Open it in an external editor.',
  notFound: 'PSD file not found.',
  emptyCanvas: 'This PSD contains no renderable pixel data.',
  layers: 'Layers',
  noLayers: 'No layer tree (composite only)',
  noMatch: 'No matching layers',
  searchLayers: 'Filter layers or text…',
  fit: 'Fit to view',
  fitShort: 'Fit',
  actualSize: 'Actual size (100%)',
  resetLayers: 'Reset',
  compositeMode: 'Composite',
  layerMode: 'Live layers',
  bgChecker: 'Checkerboard backdrop',
  bgDark: 'Dark backdrop',
  bgLight: 'Light backdrop',
  copyText: 'Copy',
  copied: 'Copied',
  exportPng: 'Export current view as PNG',
  exported: 'Exported PNG',
  soloHint: 'Click to toggle · Option/Alt+Click to solo',
  toggleLayersTip: 'Toggle layers panel (L)',
  zoomInTip: 'Zoom in (+)',
  zoomOutTip: 'Zoom out (-)',
  zoomMenuTip: 'Zoom level (double-click canvas to toggle Fit / 100%)',
  modeTip: 'Switch between saved composite and live layer compositing',
  boundsLabel: 'Bounds',
  blendLabel: 'Blend',
  opacityLabel: 'Opacity',
  textLabel: 'Text',
}

/* ─────────────────────────── Shared Per-Tab Store ─────────────────────────── */
// Bridges `sidebar.right.tab.document` (body) and `sidebar.right.tab.document.action`
// (DSH native header tools) per tab id without leaking state across tabs.
const DEFAULT_TAB_UI = Object.freeze({
  layersOpen: false,
  layerCount: 0,
  ready: false,
  exportFn: null,
})

const tabUiMap = new Map()
const tabUiListeners = new Set()

function getTabUi(tabId) {
  return tabUiMap.get(tabId) ?? DEFAULT_TAB_UI
}

function patchTabUi(tabId, patch) {
  if (!tabId) return
  const prev = tabUiMap.get(tabId) ?? DEFAULT_TAB_UI
  tabUiMap.set(tabId, { ...prev, ...patch })
  for (const fn of tabUiListeners) fn()
}

function deleteTabUi(tabId) {
  if (!tabId || !tabUiMap.has(tabId)) return
  tabUiMap.delete(tabId)
  for (const fn of tabUiListeners) fn()
}

function useTabUi(tabId) {
  return React.useSyncExternalStore(
    (cb) => {
      tabUiListeners.add(cb)
      return () => tabUiListeners.delete(cb)
    },
    () => getTabUi(tabId)
  )
}

/* ─────────────────────────── Scoped DSH Stylesheet ─────────────────────────── */
const CSS_TEXT = `
.dsh-psd-root {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  min-height: 0;
  display: flex;
  overflow: hidden;
  background: var(--dsw-alias-bg-document-preview, var(--dsw-alias-bg-layer-2, transparent));
  color: var(--dsw-alias-label-primary, #e5e7eb);
  font-family: var(--dsw-font-family, var(--dsw-font, system-ui, -apple-system, sans-serif));
  font-size: 12px;
  line-height: 1.5;
  white-space: normal;
  outline: none;
}

.dsh-psd-viewport {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.dsh-psd-scrollport {
  width: 100%;
  height: 100%;
  overflow: auto;
  display: flex;
  box-sizing: border-box;
  padding: 20px 20px 64px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsh-psd-surface {
  position: relative;
  flex: none;
  margin: auto;
  line-height: 0;
  border-radius: var(--dsw-radius-md, 8px);
  overflow: hidden;
  box-shadow: var(--dsw-elevation-prominent, 0 8px 28px rgba(0, 0, 0, 0.22));
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.2));
  user-select: none;
}

.dsh-psd-surface[data-bg="checker"] {
  background: repeating-conic-gradient(
    light-dark(rgba(0, 0, 0, 0.08), rgba(255, 255, 255, 0.09)) 0% 25%,
    light-dark(rgba(0, 0, 0, 0.02), rgba(255, 255, 255, 0.02)) 0% 50%
  ) 50% / 16px 16px;
}
.dsh-psd-surface[data-bg="dark"] { background: #141417; }
.dsh-psd-surface[data-bg="light"] { background: #f5f5f7; }

.dsh-psd-canvas {
  display: block;
  user-select: none;
}
.dsh-psd-canvas[data-pan="available"] { cursor: grab; }
.dsh-psd-canvas[data-pan="active"] { cursor: grabbing; }

.dsh-psd-highlight {
  position: absolute;
  box-sizing: border-box;
  border: 1.5px solid var(--dsw-alias-brand-primary, #3b82f6);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b82f6) 14%, transparent);
  pointer-events: none;
  z-index: 3;
}

.dsh-psd-highlight-tag {
  position: absolute;
  top: 4px;
  left: 4px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--dsw-alias-brand-primary, #3b82f6);
  color: #fff;
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10px;
  line-height: 15px;
  white-space: nowrap;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.28);
}

/* Whisper-quiet top-left meta pill */
.dsh-psd-meta-pill {
  position: absolute;
  top: 10px;
  left: 12px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 24px);
  padding: 3px 8px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.22));
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #1e1e22) 86%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: var(--dsw-alias-label-secondary, #9ca3af);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  opacity: 0.72;
  transition: opacity 150ms ease;
}
.dsh-psd-meta-pill:hover,
.dsh-psd-meta-pill[data-modified="true"] {
  opacity: 1;
}

.dsh-psd-pill-btn {
  appearance: none;
  border: none;
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-primary, inherit);
  border-radius: 5px;
  padding: 1px 6px;
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
  white-space: nowrap;
}
@media (hover: hover) {
  .dsh-psd-pill-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.24));
  }
}

/* Floating bottom dock — mirrors DSH official ZoomControls.module.css */
.dsh-psd-dock {
  position: absolute;
  z-index: 4;
  bottom: 14px;
  left: 50%;
  display: flex;
  align-items: center;
  gap: 2px;
  box-sizing: border-box;
  padding: 4px 6px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  border-radius: var(--dsw-radius-lg, 12px);
  color: var(--dsw-alias-label-primary, #e5e7eb);
  background: var(--dsw-alias-bg-layer-1, #1e1e22);
  box-shadow: 0 8px 24px light-dark(#0000001a, #00000060), 0 2px 5px light-dark(#00000009, #00000035);
  font-size: 12px;
  line-height: 18px;
  transform: translateX(-50%);
  transition: opacity 150ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

.dsh-psd-dock-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
  min-width: 28px;
  padding: 0 6px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9ca3af);
  font-family: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-psd-dock-btn:disabled {
  opacity: 0.38;
  cursor: default;
}
@media (hover: hover) {
  .dsh-psd-dock-btn:hover:not(:disabled) {
    color: var(--dsw-alias-label-primary, #fff);
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
  }
}
.dsh-psd-dock-btn[aria-pressed="true"] {
  color: var(--dsw-alias-label-primary, #fff);
  background: var(--dsw-alias-interactive-bg-hover-accent, rgba(59, 130, 246, 0.16));
}

.dsh-psd-dock-percent {
  min-width: 60px;
  color: var(--dsw-alias-label-primary, inherit);
}

.dsh-psd-sep {
  width: 1px;
  height: 14px;
  margin: 0 3px;
  background: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  flex: none;
}

.dsh-psd-zoom-wrap {
  position: relative;
  display: inline-flex;
}

.dsh-psd-menu {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%);
  min-width: 128px;
  padding: 4px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.24));
  background: var(--dsw-alias-bg-layer-1, #1e1e22);
  box-shadow: 0 8px 24px light-dark(#0000001a, #00000060), 0 2px 6px light-dark(#0000000a, #00000038);
  display: flex;
  flex-direction: column;
  gap: 1px;
  z-index: 10;
}

.dsh-psd-menu-item {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 5px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: left;
  cursor: pointer;
}
@media (hover: hover) {
  .dsh-psd-menu-item:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
  }
}
.dsh-psd-menu-item[data-selected="true"] {
  background: var(--dsw-alias-interactive-bg-hover-accent, rgba(59, 130, 246, 0.16));
  font-weight: 500;
}
.dsh-psd-menu-sep {
  height: 0.5px;
  margin: 3px 4px;
  background: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
}

/* Native 28x28 header icon buttons (mirrors TextPreview.module.css .tool) */
.dsh-psd-header-tools {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.dsh-psd-header-tool {
  appearance: none;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 6px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9ca3af);
  line-height: 1;
  cursor: pointer;
}
@media (hover: hover) {
  .dsh-psd-header-tool:hover {
    color: var(--dsw-alias-label-primary, #fff);
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
  }
}
.dsh-psd-header-tool[aria-pressed="true"] {
  color: var(--dsw-alias-label-primary, #fff);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.18));
}

/* Right-side collapsible Layers Drawer */
.dsh-psd-drawer {
  width: 256px;
  max-width: 46%;
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-left: 0.5px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.2));
  background: var(--dsw-alias-bg-layer-1, #1b1b1f);
}

.dsh-psd-drawer-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  height: 36px;
  padding: 0 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, inherit);
}

.dsh-psd-search-box {
  flex: none;
  padding: 6px 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.12));
}

.dsh-psd-search-input {
  box-sizing: border-box;
  width: 100%;
  height: 26px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.08));
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
  outline: none;
}
.dsh-psd-search-input:focus {
  border-color: var(--dsw-alias-brand-primary, #3b82f6);
}

.dsh-psd-layer-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 4px 6px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsh-psd-layer-row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 6px;
  border-radius: var(--dsw-radius-sm, 6px);
  font-size: 12px;
  cursor: pointer;
  user-select: none;
}
@media (hover: hover) {
  .dsh-psd-layer-row:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
  }
}
.dsh-psd-layer-row[data-selected="true"] {
  background: var(--dsw-alias-interactive-bg-hover-accent, rgba(59, 130, 246, 0.16));
}
.dsh-psd-layer-row[data-visible="false"] {
  opacity: 0.45;
}

.dsh-psd-eye-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #9ca3af);
  cursor: pointer;
  flex: none;
}
@media (hover: hover) {
  .dsh-psd-eye-btn:hover {
    color: var(--dsw-alias-label-primary, #fff);
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.16));
  }
}

.dsh-psd-thumb {
  width: 22px;
  height: 22px;
  border-radius: 4px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.24));
  background: repeating-conic-gradient(
    light-dark(rgba(0, 0, 0, 0.08), rgba(255, 255, 255, 0.1)) 0% 25%,
    transparent 0% 50%
  ) 50% / 8px 8px;
  color: var(--dsw-alias-label-secondary, #9ca3af);
}

.dsh-psd-layer-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary, inherit);
}

.dsh-psd-layer-meta {
  flex: none;
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  font-variant-numeric: tabular-nums;
}

.dsh-psd-inspector {
  flex: none;
  padding: 8px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.18));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.06));
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11px;
}

.dsh-psd-insp-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--dsw-alias-label-secondary, #9ca3af);
}

.dsh-psd-insp-val {
  color: var(--dsw-alias-label-primary, inherit);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-variant-numeric: tabular-nums;
}

.dsh-psd-insp-text {
  margin: 2px 0 0;
  padding: 5px 7px;
  max-height: 68px;
  overflow: auto;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-1, rgba(0, 0, 0, 0.14));
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.16));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}

.dsh-psd-status {
  box-sizing: border-box;
  margin: 0;
  padding: 20px;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
  font-family: var(--dsw-font-family, var(--dsw-font, system-ui, -apple-system, sans-serif));
  font-size: 13px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary, #9ca3af);
  white-space: normal;
}

.dsh-psd-swatch {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1px solid var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.4));
  display: inline-block;
  flex: none;
}
.dsh-psd-swatch[data-bg="checker"] {
  background: repeating-conic-gradient(#888 0% 25%, #ddd 0% 50%) 50% / 6px 6px;
}
.dsh-psd-swatch[data-bg="dark"] { background: #18181b; }
.dsh-psd-swatch[data-bg="light"] { background: #f4f4f5; }
`

function ensureStyles() {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ELEMENT_ID)) return
  const el = document.createElement('style')
  el.id = STYLE_ELEMENT_ID
  el.textContent = CSS_TEXT
  document.head.appendChild(el)
}

/* ─────────────────────────── Crisp Inline SVG Icons ─────────────────────────── */
function SvgIcon({ size = 15, children }) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    children
  )
}

const IconMinus = () => h(SvgIcon, { size: 14 }, h('path', { d: 'M3 8h10' }))
const IconPlus = () => h(SvgIcon, { size: 14 }, h('path', { d: 'M8 3v10M3 8h10' }))
const IconChevronDown = () => h(SvgIcon, { size: 12 }, h('path', { d: 'M4.5 6.5 8 10l3.5-3.5' }))
const IconChevronRight = () => h(SvgIcon, { size: 12 }, h('path', { d: 'M6.5 4.5 10 8l-3.5 3.5' }))
const IconLayers = ({ size = 15 } = {}) =>
  h(
    SvgIcon,
    { size },
    h('path', { d: 'M8 2.2 2 5.4 8 8.6l6-3.2L8 2.2Z' }),
    h('path', { d: 'M2 8.2 8 11.4l6-3.2' }),
    h('path', { d: 'M2 11 8 14.2 14 11' })
  )
const IconDownload = ({ size = 15 } = {}) =>
  h(
    SvgIcon,
    { size },
    h('path', { d: 'M8 2.5v7.5' }),
    h('path', { d: 'M5 7.5 8 10.5l3-3' }),
    h('path', { d: 'M2.8 11.8v1.2a.8.8 0 0 0 .8.8h8.8a.8.8 0 0 0 .8-.8v-1.2' })
  )
const IconEyeOpen = () =>
  h(
    SvgIcon,
    { size: 13 },
    h('path', { d: 'M1.8 8s2.2-4 6.2-4 6.2 4 6.2 4-2.2 4-6.2 4-6.2-4-6.2-4Z' }),
    h('circle', { cx: 8, cy: 8, r: 1.6 })
  )
const IconEyeOff = () =>
  h(
    SvgIcon,
    { size: 13 },
    h('path', { d: 'M2.2 2.2 13.8 13.8' }),
    h('path', { d: 'M6.2 4.3A6.5 6.5 0 0 1 8 4c4 0 6.2 4 6.2 4a11 11 0 0 1-2.1 2.5' }),
    h('path', { d: 'M4.2 5.4A11.3 11.3 0 0 0 1.8 8s2.2 4 6.2 4c.8 0 1.5-.1 2.1-.4' })
  )
const IconFolder = () =>
  h(
    SvgIcon,
    { size: 13 },
    h('path', { d: 'M2 4.2a1 1 0 0 1 1-1h3l1.3 1.4H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7.4Z' })
  )
const IconTextType = () =>
  h(SvgIcon, { size: 13 }, h('path', { d: 'M3.5 4h9M8 4v8.5M6 12.5h4' }))
const IconReset = () =>
  h(
    SvgIcon,
    { size: 13 },
    h('path', { d: 'M3.2 8a4.8 4.8 0 1 1 1.3 3.3' }),
    h('path', { d: 'M3.2 11.8V8.2h3.6' })
  )
const IconCheck = () => h(SvgIcon, { size: 12 }, h('path', { d: 'M3.5 8.5 6.5 11.5 12.5 4.5' }))

/* ─────────────────────────── Utilities ─────────────────────────── */
function displayName(address) {
  const raw = String(address ?? '')
  const tail = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1)
  try {
    const decoded = decodeURIComponent(tail)
    return decoded === '' ? 'design.psd' : decoded
  } catch {
    return tail === '' ? 'design.psd' : tail
  }
}

function fileAddressOf(address) {
  if (typeof address !== 'string' || !address.startsWith(FILE_ADDRESS_PREFIX)) return undefined
  const end = address.search(/[?#]/)
  const parts = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end).split('/')
  if (parts[0] !== 'session') return undefined
  const id = parts[1]
  const segments = parts.slice(2)
  if (!id || segments.length === 0) return undefined
  try {
    return { sessionId: decodeURIComponent(id), path: segments.map(decodeURIComponent).join('/') }
  } catch {
    return undefined
  }
}

function sizeText(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function clampZoom(z) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z))
}

function steppedZoom(current, dir) {
  if (dir > 0) {
    const next = ZOOM_PRESETS.find((z) => z > current + 0.02)
    return next ?? clampZoom(current * 1.25)
  }
  for (let i = ZOOM_PRESETS.length - 1; i >= 0; i--) {
    if (ZOOM_PRESETS[i] < current - 0.02) return ZOOM_PRESETS[i]
  }
  return clampZoom(current * 0.8)
}

function fitScaleFor(viewportW, viewportH, docW, docH) {
  if (!viewportW || !viewportH || !docW || !docH) return 1
  const availW = Math.max(40, viewportW - 44)
  const availH = Math.max(40, viewportH - 88)
  return Math.min(1, availW / docW, availH / docH)
}

function decodePsdBuffer(arrayBuffer) {
  const reader = createReader(arrayBuffer, 0, arrayBuffer.byteLength)
  const psd = readPsd(reader, { skipThumbnail: true, useImageData: false })
  const tree = buildLayerTree(psd.children)
  const initialVisibility = collectInitialVisibility(tree)
  const layerCount = countLayers(tree)
  const hasUsableComposite = Boolean(psd.canvas) && (layerCount === 0 || !isBlankComposite(psd.canvas))
  return { psd, tree, initialVisibility, layerCount, hasUsableComposite }
}

/* ─────────────────────────── Layer Thumbnail ─────────────────────────── */
const LayerThumb = React.memo(function LayerThumb({ node }) {
  const ref = React.useRef(null)
  React.useEffect(() => {
    const el = ref.current
    if (!el || !node.canvas || node.canvas.width <= 0 || node.canvas.height <= 0) return
    const ctx = el.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, 22, 22)
    const ratio = Math.min(20 / node.canvas.width, 20 / node.canvas.height)
    const dw = Math.max(1, node.canvas.width * ratio)
    const dh = Math.max(1, node.canvas.height * ratio)
    ctx.drawImage(node.canvas, (22 - dw) / 2, (22 - dh) / 2, dw, dh)
  }, [node.canvas])

  if (node.isGroup) {
    return h('span', { className: 'dsh-psd-thumb', style: { background: 'transparent', border: 'none' } }, h(IconFolder))
  }
  if (node.isText && !node.canvas) {
    return h('span', { className: 'dsh-psd-thumb' }, h(IconTextType))
  }
  if (node.canvas) {
    return h(
      'span',
      { className: 'dsh-psd-thumb' },
      h('canvas', { ref, width: 22, height: 22, style: { display: 'block', width: '22px', height: '22px' } })
    )
  }
  return h('span', { className: 'dsh-psd-thumb' }, h(IconLayers, { size: 11 }))
})

/* ─────────────────────────── Layer Tree Rows ─────────────────────────── */
function LayerItems({
  nodes,
  depth,
  visibility,
  collapsed,
  selectedId,
  onToggleVisible,
  onToggleCollapse,
  onSelect,
  onHover,
  t,
}) {
  return nodes.map((node) => {
    const visible = Boolean(visibility[node.id])
    const isCollapsed = Boolean(collapsed[node.id])
    const isSelected = selectedId === node.id
    return h(
      React.Fragment,
      { key: node.id },
      h(
        'div',
        {
          className: 'dsh-psd-layer-row',
          style: { paddingLeft: `${6 + depth * 14}px` },
          'data-layer-id': node.id,
          'data-visible': String(visible),
          'data-selected': String(isSelected),
          onClick: () => onSelect(node.id),
          onPointerEnter: () => onHover(node.id),
          onPointerLeave: () => onHover(null),
        },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-psd-eye-btn',
            title: t('soloHint'),
            'aria-pressed': visible,
            onClick: (e) => {
              e.stopPropagation()
              onToggleVisible(node.id, e.altKey)
            },
          },
          visible ? h(IconEyeOpen) : h(IconEyeOff)
        ),
        node.isGroup
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-psd-eye-btn',
                style: { width: '16px' },
                onClick: (e) => {
                  e.stopPropagation()
                  onToggleCollapse(node.id)
                },
              },
              isCollapsed ? h(IconChevronRight) : h(IconChevronDown)
            )
          : null,
        h(LayerThumb, { node }),
        h('span', { className: 'dsh-psd-layer-name', title: node.text ? `${node.name}: ${node.text}` : node.name }, node.name),
        node.opacity < 0.995
          ? h('span', { className: 'dsh-psd-layer-meta' }, `${Math.round(node.opacity * 100)}%`)
          : null
      ),
      node.isGroup && !isCollapsed && node.children.length > 0
        ? h(LayerItems, {
            nodes: node.children,
            depth: depth + 1,
            visibility,
            collapsed,
            selectedId,
            onToggleVisible,
            onToggleCollapse,
            onSelect,
            onHover,
            t,
          })
        : null
    )
  })
}

/* ─────────────────────────── Header Action Slot ─────────────────────────── */
function PsdHeaderActions(props) {
  ensureStyles()
  const tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
  const tabId = tabInfo?.tab?.id ?? '__default__'
  const ui = useTabUi(tabId)
  const t = props.t
  if (!ui.ready) return null

  return h(
    'span',
    { className: 'dsh-psd-header-tools', 'data-psd-header-tools': 'true' },
    h(
      'button',
      {
        type: 'button',
        className: 'dsh-psd-header-tool',
        title: `${t('toggleLayersTip')} (${ui.layerCount})`,
        'aria-label': t('layers'),
        'aria-pressed': ui.layersOpen,
        'data-psd-header-action': 'layers',
        onClick: () => patchTabUi(tabId, { layersOpen: !ui.layersOpen }),
      },
      h(IconLayers, { size: 15 })
    ),
    ui.exportFn
      ? h(
          'button',
          {
            type: 'button',
            className: 'dsh-psd-header-tool',
            title: t('exportPng'),
            'aria-label': t('exportPng'),
            'data-psd-header-action': 'export-png',
            onClick: () => ui.exportFn?.(),
          },
          h(IconDownload, { size: 15 })
        )
      : null
  )
}

/* ─────────────────────────── Main PSD Body ─────────────────────────── */
function PsdBody(props) {
  ensureStyles()
  const { content, resourceAddress, t, scrollportRef } = props
  const tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
  const tabId = tabInfo?.tab?.id ?? '__default__'
  const tabSignal = tabInfo?.tab?.signal
  const tabUi = useTabUi(tabId)

  const request = content !== undefined && content.kind === 'renderer' ? content : undefined
  const file = React.useMemo(() => fileAddressOf(resourceAddress), [resourceAddress])
  const revision = request?.revision ?? 0

  const [loadState, setLoadState] = React.useState({ status: 'loading' })
  const [visibility, setVisibility] = React.useState({})
  const [collapsed, setCollapsed] = React.useState({})
  const [forceLayerMode, setForceLayerMode] = React.useState(false)
  const [bgMode, setBgMode] = React.useState('checker') // 'checker' | 'dark' | 'light'
  const [zoomMode, setZoomMode] = React.useState('fit') // 'fit' | 'fixed'
  const [fixedScale, setFixedScale] = React.useState(1)
  const [viewportSize, setViewportSize] = React.useState({ w: 0, h: 0 })
  const [zoomMenuOpen, setZoomMenuOpen] = React.useState(false)
  const [hoveredLayerId, setHoveredLayerId] = React.useState(null)
  const [selectedLayerId, setSelectedLayerId] = React.useState(null)
  const [layerQuery, setLayerQuery] = React.useState('')
  const [copiedId, setCopiedId] = React.useState(null)
  const [panState, setPanState] = React.useState('none') // 'none' | 'available' | 'active'

  const rootRef = React.useRef(null)
  const scrollportElRef = React.useRef(null)
  const canvasRef = React.useRef(null)
  const dragRef = React.useRef(null)
  const zoomMenuRef = React.useRef(null)
  const spaceHeldRef = React.useRef(false)

  // Cleanup per-tab store when tab closes
  React.useEffect(() => {
    if (!tabSignal) return undefined
    const onAbort = () => deleteTabUi(tabId)
    tabSignal.addEventListener('abort', onAbort, { once: true })
    return () => tabSignal.removeEventListener('abort', onAbort)
  }, [tabId, tabSignal])

  // Fetch & decode PSD on file/revision change
  React.useEffect(() => {
    if (!file || !request) return undefined
    const controller = new AbortController()
    setLoadState({ status: 'loading' })
    patchTabUi(tabId, { ready: false, layerCount: 0, exportFn: null })

    const query = new URLSearchParams({ sessionId: file.sessionId, path: file.path }).toString()
    fetch(`${FILE_ROUTE}?${query}`, { signal: controller.signal })
      .then(async (res) => {
        if (res.status === 413) {
          const info = await res.json().catch(() => ({}))
          throw { kind: 'too-large', limit: sizeText(info.limit ?? 256 * 1024 * 1024) }
        }
        if (res.status === 404) throw { kind: 'not-found' }
        if (!res.ok) throw { kind: 'http', status: res.status }
        const version = res.headers.get('x-dsh-file-version') ?? ''
        const sizeHeader = Number(res.headers.get('x-dsh-file-size') ?? 0)
        const buf = await res.arrayBuffer()
        return { buf, version, size: sizeHeader || buf.byteLength }
      })
      .then(({ buf, version, size }) => {
        if (controller.signal.aborted) return
        const decoded = decodePsdBuffer(buf)
        setVisibility(decoded.initialVisibility)
        setCollapsed({})
        setForceLayerMode(false)
        setZoomMode('fit')
        setFixedScale(1)
        setSelectedLayerId(null)
        setHoveredLayerId(null)
        setLayerQuery('')
        setLoadState({ status: 'ready', decoded, size, version })
        request.loaded(version)
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        let message = t('failed')
        if (err && err.kind === 'too-large') message = t('tooLarge', { limit: err.limit })
        else if (err && err.kind === 'not-found') message = t('notFound')
        else if (err instanceof Error && err.message) message = `${t('failed')} (${err.message})`
        setLoadState({ status: 'error', message })
        request.failed()
      })

    return () => controller.abort()
  }, [file, revision, tabId])

  const decoded = loadState.status === 'ready' ? loadState.decoded : undefined
  const modified = React.useMemo(
    () => (decoded ? isVisibilityModified(decoded.initialVisibility, visibility) : false),
    [decoded, visibility]
  )
  const useLiveComposite = Boolean(decoded && (!decoded.hasUsableComposite || modified || forceLayerMode))
  const fitScale = React.useMemo(
    () => (decoded ? fitScaleFor(viewportSize.w, viewportSize.h, decoded.psd.width, decoded.psd.height) : 1),
    [decoded, viewportSize.w, viewportSize.h]
  )
  const effectiveScale = zoomMode === 'fit' ? fitScale : fixedScale
  const effectiveScaleRef = React.useRef(effectiveScale)
  effectiveScaleRef.current = effectiveScale

  // Register export PNG handler & metadata into shared per-tab UI store
  const exportCurrentPng = React.useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return
    const stem = displayName(resourceAddress).replace(/\.(psd|psb)$/i, '')
    canvas.toBlob((blob) => {
      if (!blob) return
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${stem}.png`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }, 'image/png')
  }, [resourceAddress])

  React.useEffect(() => {
    if (!decoded) return
    patchTabUi(tabId, {
      ready: true,
      layerCount: decoded.layerCount,
      exportFn: exportCurrentPng,
    })
  }, [decoded, tabId, exportCurrentPng])

  // Observe scrollport dimensions for accurate Fit-to-View scaling & pan availability
  const measureViewport = React.useCallback(() => {
    const el = scrollportElRef.current
    if (!el) return
    setViewportSize((prev) =>
      prev.w === el.clientWidth && prev.h === el.clientHeight ? prev : { w: el.clientWidth, h: el.clientHeight }
    )
    const canPan = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1
    setPanState((curr) => (curr === 'active' ? curr : canPan ? 'available' : 'none'))
  }, [])

  const attachScrollport = React.useCallback(
    (el) => {
      scrollportElRef.current = el
      if (typeof scrollportRef === 'function') scrollportRef(el)
      if (el) measureViewport()
    },
    [scrollportRef, measureViewport]
  )

  React.useEffect(() => {
    const el = scrollportElRef.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(measureViewport)
    ro.observe(el)
    measureViewport()
    return () => ro.disconnect()
  }, [decoded, tabUi.layersOpen, effectiveScale, measureViewport])

  // Paint active canvas (either saved composite or live layer composite)
  React.useEffect(() => {
    if (!decoded || !canvasRef.current) return
    const target = canvasRef.current
    const src = useLiveComposite ? compositePsdLayers(decoded.psd, visibility) : decoded.psd.canvas
    if (!src || src.width <= 0 || src.height <= 0) return

    let outW = src.width
    let outH = src.height
    const pixels = outW * outH
    if (pixels > MAX_DISPLAY_PIXELS) {
      const ratio = Math.sqrt(MAX_DISPLAY_PIXELS / pixels)
      outW = Math.max(1, Math.floor(outW * ratio))
      outH = Math.max(1, Math.floor(outH * ratio))
    }

    target.width = outW
    target.height = outH
    const ctx = target.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, outW, outH)
    ctx.drawImage(src, 0, 0, outW, outH)
    measureViewport()
  }, [decoded, visibility, useLiveComposite, measureViewport])

  // Close zoom preset menu on outside click
  React.useEffect(() => {
    if (!zoomMenuOpen) return undefined
    const onDown = (e) => {
      if (zoomMenuRef.current && !zoomMenuRef.current.contains(e.target)) {
        setZoomMenuOpen(false)
      }
    }
    window.addEventListener('pointerdown', onDown)
    return () => window.removeEventListener('pointerdown', onDown)
  }, [zoomMenuOpen])

  // Cursor-anchored zoom (matches ZoomViewport.tsx)
  const zoomToAt = React.useCallback((nextScale, clientX, clientY) => {
    const clamped = clampZoom(nextScale)
    const el = scrollportElRef.current
    const prev = effectiveScaleRef.current
    setZoomMode('fixed')
    setFixedScale(clamped)
    if (!el || prev <= 0 || clamped === prev) return
    const rect = el.getBoundingClientRect()
    const px = clientX === undefined ? el.clientWidth / 2 : clientX - rect.left
    const py = clientY === undefined ? el.clientHeight / 2 : clientY - rect.top
    const ratio = clamped / prev
    requestAnimationFrame(() => {
      el.scrollLeft = Math.max(0, (el.scrollLeft + px) * ratio - px)
      el.scrollTop = Math.max(0, (el.scrollTop + py) * ratio - py)
    })
  }, [])

  // Smooth Ctrl/Cmd+Wheel pinch zoom on scrollport
  React.useEffect(() => {
    const el = scrollportElRef.current
    if (!el || !decoded) return undefined
    const onWheel = (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1
      const delta = Math.max(-40, Math.min(40, e.deltaY * unit))
      const next = effectiveScaleRef.current * Math.exp(-delta * 0.01)
      zoomToAt(next, e.clientX, e.clientY)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [decoded, zoomToAt])

  const handleToggleVisible = React.useCallback(
    (id, isSolo) => {
      if (!decoded) return
      if (isSolo) {
        setVisibility((prev) => soloLayerVisibility(decoded.tree, id, prev, decoded.initialVisibility))
      } else {
        setVisibility((prev) => ({ ...prev, [id]: !prev[id] }))
      }
    },
    [decoded]
  )

  const handleToggleCollapse = React.useCallback((id) => {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))
  }, [])

  const handleResetLayers = React.useCallback(() => {
    if (!decoded) return
    setVisibility({ ...decoded.initialVisibility })
    setForceLayerMode(false)
  }, [decoded])

  const handleCopyText = React.useCallback((id, text) => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text).catch(() => {})
    }
    setCopiedId(id)
    setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1200)
  }, [])

  const toggleLayersOpen = React.useCallback(() => {
    patchTabUi(tabId, { layersOpen: !getTabUi(tabId).layersOpen })
  }, [tabId])

  const cycleBg = React.useCallback(() => {
    setBgMode((m) => (m === 'checker' ? 'dark' : m === 'dark' ? 'light' : 'checker'))
  }, [])

  // Keyboard shortcuts when viewer is focused (0 / 1 / + / - / L / B / R)
  const handleKeyDown = React.useCallback(
    (e) => {
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (e.key === ' ') {
        spaceHeldRef.current = true
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === '0') {
        e.preventDefault()
        setZoomMode('fit')
      } else if (e.key === '1') {
        e.preventDefault()
        zoomToAt(1)
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        zoomToAt(steppedZoom(effectiveScaleRef.current, 1))
      } else if (e.key === '-') {
        e.preventDefault()
        zoomToAt(steppedZoom(effectiveScaleRef.current, -1))
      } else if (e.key === 'l' || e.key === 'L') {
        e.preventDefault()
        toggleLayersOpen()
      } else if (e.key === 'b' || e.key === 'B') {
        e.preventDefault()
        cycleBg()
      } else if ((e.key === 'r' || e.key === 'R') && modified) {
        e.preventDefault()
        handleResetLayers()
      }
    },
    [zoomToAt, toggleLayersOpen, cycleBg, modified, handleResetLayers]
  )

  const handleKeyUp = React.useCallback((e) => {
    if (e.key === ' ') spaceHeldRef.current = false
  }, [])

  // Pointer-captured drag-to-pan (mirrors pan.ts)
  const handleCanvasPointerDown = React.useCallback((e) => {
    if (e.button !== 0) return
    const el = scrollportElRef.current
    if (!el) return
    const canPan =
      spaceHeldRef.current || el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1
    if (!canPan) return
    e.preventDefault()
    dragRef.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      sl: el.scrollLeft,
      st: el.scrollTop,
    }
    e.currentTarget.setPointerCapture?.(e.pointerId)
    setPanState('active')
  }, [])

  const handleCanvasPointerMove = React.useCallback((e) => {
    const d = dragRef.current
    const el = scrollportElRef.current
    if (!d || !el || e.pointerId !== d.id) return
    el.scrollLeft = d.sl - (e.clientX - d.x)
    el.scrollTop = d.st - (e.clientY - d.y)
  }, [])

  const finishPan = React.useCallback(
    (e) => {
      const d = dragRef.current
      if (!d) return
      dragRef.current = null
      if (e?.currentTarget?.hasPointerCapture?.(d.id)) {
        e.currentTarget.releasePointerCapture(d.id)
      }
      const el = scrollportElRef.current
      const canPan = el && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
      setPanState(canPan ? 'available' : 'none')
    },
    []
  )

  // Double-click canvas toggles Fit <-> 100% anchored at cursor
  const handleDoubleClick = React.useCallback(
    (e) => {
      if (zoomMode === 'fit') {
        zoomToAt(1, e.clientX, e.clientY)
      } else {
        setZoomMode('fit')
      }
    },
    [zoomMode, zoomToAt]
  )

  const filteredTree = React.useMemo(
    () => (decoded ? filterLayerTree(decoded.tree, layerQuery) : []),
    [decoded, layerQuery]
  )
  const selectedNode = React.useMemo(
    () => (decoded && selectedLayerId ? findNodeById(decoded.tree, selectedLayerId) : null),
    [decoded, selectedLayerId]
  )
  const highlightNode = React.useMemo(() => {
    if (!decoded) return null
    const id = hoveredLayerId ?? selectedLayerId
    return id ? findNodeById(decoded.tree, id) : null
  }, [decoded, hoveredLayerId, selectedLayerId])

  if (!file || !request || loadState.status === 'loading') {
    return h('div', { className: 'dsh-psd-status', role: 'status', 'data-psd-status': 'loading' }, t('loading'))
  }

  if (loadState.status === 'error') {
    return h('div', { className: 'dsh-psd-status', role: 'alert', 'data-psd-status': 'error' }, loadState.message)
  }

  const { psd, tree, layerCount } = decoded
  if (!psd.canvas && layerCount === 0) {
    return h('div', { className: 'dsh-psd-status', role: 'alert', 'data-psd-status': 'empty' }, t('emptyCanvas'))
  }

  const displayW = Math.max(1, Math.round(psd.width * effectiveScale))
  const displayH = Math.max(1, Math.round(psd.height * effectiveScale))

  const metaSummary = `${psd.width}×${psd.height} · ${colorModeLabel(psd.colorMode)} ${psd.bitsPerChannel ?? 8}b · ${sizeText(loadState.size)}`
  const bgTooltip = bgMode === 'checker' ? t('bgChecker') : bgMode === 'dark' ? t('bgDark') : t('bgLight')

  return h(
    'div',
    {
      ref: rootRef,
      className: 'dsh-psd-root',
      tabIndex: -1,
      'data-psd-preview': 'ready',
      'data-psd-file': displayName(resourceAddress),
      onKeyDown: handleKeyDown,
      onKeyUp: handleKeyUp,
    },
    // Main canvas viewport
    h(
      'div',
      { className: 'dsh-psd-viewport' },
      // Top-left whisper-quiet metadata pill
      h(
        'div',
        { className: 'dsh-psd-meta-pill', 'data-modified': String(modified) },
        h('span', { title: displayName(resourceAddress) }, metaSummary),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-psd-pill-btn',
            title: t('modeTip'),
            'data-action': 'toggle-mode',
            onClick: () => {
              if (!decoded.hasUsableComposite || layerCount === 0) return
              if (modified) {
                setVisibility({ ...decoded.initialVisibility })
                setForceLayerMode(false)
              } else {
                setForceLayerMode((v) => !v)
              }
            },
          },
          useLiveComposite ? t('layerMode') : t('compositeMode')
        ),
        modified
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-psd-pill-btn',
                'data-action': 'reset-layers',
                onClick: handleResetLayers,
              },
              t('resetLayers')
            )
          : null
      ),
      // Scrollable artwork stage
      h(
        'div',
        { ref: attachScrollport, className: 'dsh-psd-scrollport', 'data-document-zoom-scrollport': 'true' },
        h(
          'div',
          {
            className: 'dsh-psd-surface',
            'data-bg': bgMode,
            style: { width: `${displayW}px`, height: `${displayH}px` },
          },
          h('canvas', {
            ref: canvasRef,
            className: 'dsh-psd-canvas',
            'data-psd-canvas': 'true',
            'data-pan': panState,
            style: { width: `${displayW}px`, height: `${displayH}px` },
            onPointerDown: handleCanvasPointerDown,
            onPointerMove: handleCanvasPointerMove,
            onPointerUp: finishPan,
            onPointerCancel: finishPan,
            onDoubleClick: handleDoubleClick,
          }),
          // Figma-style layer bounds highlight overlay
          highlightNode?.bounds
            ? h(
                'div',
                {
                  className: 'dsh-psd-highlight',
                  'data-psd-highlight': highlightNode.id,
                  style: {
                    left: `${Math.round(highlightNode.bounds.left * effectiveScale)}px`,
                    top: `${Math.round(highlightNode.bounds.top * effectiveScale)}px`,
                    width: `${Math.max(2, Math.round(highlightNode.bounds.width * effectiveScale))}px`,
                    height: `${Math.max(2, Math.round(highlightNode.bounds.height * effectiveScale))}px`,
                  },
                },
                h(
                  'span',
                  { className: 'dsh-psd-highlight-tag' },
                  `${highlightNode.name} · ${Math.round(highlightNode.bounds.width)}×${Math.round(highlightNode.bounds.height)}`
                )
              )
            : null
        )
      ),
      // Floating bottom dock (mirrors DSH ZoomControls)
      h(
        'div',
        { className: 'dsh-psd-dock', role: 'toolbar', 'data-psd-dock': 'true' },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-psd-dock-btn',
            title: t('zoomOutTip'),
            'aria-label': t('zoomOutTip'),
            disabled: effectiveScale <= MIN_ZOOM + 0.001,
            'data-action': 'zoom-out',
            onClick: () => zoomToAt(steppedZoom(effectiveScaleRef.current, -1)),
          },
          h(IconMinus)
        ),
        h(
          'div',
          { ref: zoomMenuRef, className: 'dsh-psd-zoom-wrap' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-psd-dock-btn dsh-psd-dock-percent',
              title: t('zoomMenuTip'),
              'aria-expanded': zoomMenuOpen,
              'data-action': 'zoom-menu',
              onClick: () => setZoomMenuOpen((v) => !v),
            },
            h('span', null, `${Math.round(effectiveScale * 100)}%`),
            h(IconChevronDown)
          ),
          zoomMenuOpen
            ? h(
                'div',
                { className: 'dsh-psd-menu', role: 'menu', 'data-psd-zoom-menu': 'open' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-psd-menu-item',
                    'data-selected': String(zoomMode === 'fit'),
                    'data-action': 'zoom-fit',
                    onClick: () => {
                      setZoomMode('fit')
                      setZoomMenuOpen(false)
                    },
                  },
                  h('span', null, t('fit')),
                  zoomMode === 'fit' ? h(IconCheck) : null
                ),
                h('div', { className: 'dsh-psd-menu-sep' }),
                ...ZOOM_PRESETS.map((preset) => {
                  const selected = zoomMode === 'fixed' && Math.abs(fixedScale - preset) < 0.01
                  return h(
                    'button',
                    {
                      key: preset,
                      type: 'button',
                      className: 'dsh-psd-menu-item',
                      'data-selected': String(selected),
                      onClick: () => {
                        zoomToAt(preset)
                        setZoomMenuOpen(false)
                      },
                    },
                    h('span', null, `${Math.round(preset * 100)}%`),
                    selected ? h(IconCheck) : null
                  )
                })
              )
            : null
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-psd-dock-btn',
            title: t('zoomInTip'),
            'aria-label': t('zoomInTip'),
            disabled: effectiveScale >= MAX_ZOOM - 0.001,
            'data-action': 'zoom-in',
            onClick: () => zoomToAt(steppedZoom(effectiveScaleRef.current, 1)),
          },
          h(IconPlus)
        ),
        h('span', { className: 'dsh-psd-sep', 'aria-hidden': 'true' }),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-psd-dock-btn',
            title: `${bgTooltip} (B)`,
            'aria-label': bgTooltip,
            'data-action': 'bg-cycle',
            onClick: cycleBg,
          },
          h('span', { className: 'dsh-psd-swatch', 'data-bg': bgMode })
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-psd-dock-btn',
            title: t('toggleLayersTip'),
            'aria-pressed': tabUi.layersOpen,
            'data-action': 'toggle-layers',
            onClick: toggleLayersOpen,
          },
          h(IconLayers, { size: 14 }),
          h('span', null, `${layerCount}`)
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-psd-dock-btn',
            title: t('exportPng'),
            'aria-label': t('exportPng'),
            'data-action': 'export-png',
            onClick: exportCurrentPng,
          },
          h(IconDownload, { size: 14 })
        )
      )
    ),
    // Collapsible Layers & Inspector Drawer
    tabUi.layersOpen
      ? h(
          'aside',
          { className: 'dsh-psd-drawer', 'data-psd-layers': 'open' },
          h(
            'div',
            { className: 'dsh-psd-drawer-head' },
            h('span', null, `${t('layers')} (${layerCount})`),
            modified
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-psd-pill-btn',
                    title: `${t('resetLayers')} (R)`,
                    'data-action': 'reset-layers-drawer',
                    onClick: handleResetLayers,
                  },
                  h(IconReset)
                )
              : null
          ),
          tree.length > 0
            ? h(
                'div',
                { className: 'dsh-psd-search-box' },
                h('input', {
                  type: 'search',
                  className: 'dsh-psd-search-input',
                  placeholder: t('searchLayers'),
                  value: layerQuery,
                  'data-psd-layer-search': 'true',
                  onChange: (e) => setLayerQuery(e.target.value),
                })
              )
            : null,
          h(
            'div',
            { className: 'dsh-psd-layer-list' },
            tree.length === 0
              ? h('div', { className: 'dsh-psd-status', style: { height: 'auto', padding: '16px 8px', fontSize: '12px' } }, t('noLayers'))
              : filteredTree.length === 0
                ? h('div', { className: 'dsh-psd-status', style: { height: 'auto', padding: '16px 8px', fontSize: '12px' } }, t('noMatch'))
                : h(LayerItems, {
                    nodes: filteredTree,
                    depth: 0,
                    visibility,
                    collapsed,
                    selectedId: selectedLayerId,
                    onToggleVisible: handleToggleVisible,
                    onToggleCollapse: handleToggleCollapse,
                    onSelect: (id) => setSelectedLayerId((curr) => (curr === id ? null : id)),
                    onHover: setHoveredLayerId,
                    t,
                  })
          ),
          // Selected layer inspector footer
          selectedNode
            ? h(
                'div',
                { className: 'dsh-psd-inspector', 'data-psd-inspector': selectedNode.id },
                selectedNode.bounds
                  ? h(
                      'div',
                      { className: 'dsh-psd-insp-row' },
                      h('span', null, t('boundsLabel')),
                      h(
                        'span',
                        { className: 'dsh-psd-insp-val' },
                        `${Math.round(selectedNode.bounds.left)}, ${Math.round(selectedNode.bounds.top)} · ${Math.round(selectedNode.bounds.width)}×${Math.round(selectedNode.bounds.height)}`
                      )
                    )
                  : null,
                h(
                  'div',
                  { className: 'dsh-psd-insp-row' },
                  h('span', null, `${t('blendLabel')} / ${t('opacityLabel')}`),
                  h(
                    'span',
                    { className: 'dsh-psd-insp-val' },
                    `${selectedNode.blendMode} · ${Math.round(selectedNode.opacity * 100)}%`
                  )
                ),
                selectedNode.isText
                  ? h(
                      React.Fragment,
                      null,
                      h(
                        'div',
                        { className: 'dsh-psd-insp-row' },
                        h('span', null, t('textLabel')),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-psd-pill-btn',
                            'data-action': 'copy-layer-text',
                            onClick: () => handleCopyText(selectedNode.id, selectedNode.text),
                          },
                          copiedId === selectedNode.id ? t('copied') : t('copyText')
                        )
                      ),
                      h('div', { className: 'dsh-psd-insp-text' }, selectedNode.text)
                    )
                  : null
              )
            : null
        )
      : null
  )
}

export const inject = ['documentPreviews', 'slots', 'locale']

export function apply(ctx) {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'psd-preview: dictionaries')
  ctx.effect(
    () =>
      ctx.documentPreviews.register({
        id: PSD_BODY_ID,
        extensions: PSD_EXTENSIONS,
        binaryExtensions: PSD_EXTENSIONS,
        priority: 'extension',
        title: () => t('title'),
        loading: 'renderer',
        wrap: false,
      }),
    'psd-preview: renderer metadata'
  )
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.tab.document', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.tab.document',
            key: PSD_BODY_ID,
            locale: NS,
          },
          PsdBody
        )
      ),
    'psd-preview: document body'
  )
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.tab.document.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.tab.document.action',
            key: PSD_BODY_ID,
            locale: NS,
          },
          PsdHeaderActions
        )
      ),
    'psd-preview: header actions'
  )
}
