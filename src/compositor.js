/**
 * Pure PSD layer-tree helpers, solo visibility logic, and Canvas2D compositor.
 */

export const COLOR_MODE_NAMES = {
  0: 'Bitmap',
  1: 'Grayscale',
  2: 'Indexed',
  3: 'RGB',
  4: 'CMYK',
  7: 'Multichannel',
  8: 'Duotone',
  9: 'Lab',
}

const BLEND_MODE_MAP = {
  normal: 'source-over',
  'pass through': 'source-over',
  dissolve: 'source-over',
  darken: 'darken',
  multiply: 'multiply',
  'color burn': 'color-burn',
  'linear burn': 'multiply',
  'darker color': 'darken',
  lighten: 'lighten',
  screen: 'screen',
  'color dodge': 'color-dodge',
  'linear dodge': 'lighter',
  'lighter color': 'lighten',
  overlay: 'overlay',
  'soft light': 'soft-light',
  'hard light': 'hard-light',
  'vivid light': 'hard-light',
  'linear light': 'hard-light',
  'pin light': 'overlay',
  'hard mix': 'hard-light',
  difference: 'difference',
  exclusion: 'exclusion',
  subtract: 'difference',
  divide: 'screen',
  hue: 'hue',
  saturation: 'saturation',
  color: 'color',
  luminosity: 'luminosity',
}

export function mapBlendMode(mode) {
  if (typeof mode !== 'string') return 'source-over'
  return BLEND_MODE_MAP[mode.toLowerCase()] ?? 'source-over'
}

export function colorModeLabel(colorMode) {
  return COLOR_MODE_NAMES[colorMode] ?? `Mode ${String(colorMode ?? '?')}`
}

/**
 * Normalize ag-psd opacity into [0, 1].
 */
export function normalizeOpacity(opacity) {
  if (typeof opacity !== 'number' || !Number.isFinite(opacity)) return 1
  if (opacity > 1) return Math.max(0, Math.min(1, opacity / 255))
  return Math.max(0, Math.min(1, opacity))
}

function ownBoundsOf(layer) {
  const left = typeof layer.left === 'number' && Number.isFinite(layer.left) ? layer.left : undefined
  const top = typeof layer.top === 'number' && Number.isFinite(layer.top) ? layer.top : undefined
  let right = typeof layer.right === 'number' && Number.isFinite(layer.right) ? layer.right : undefined
  let bottom = typeof layer.bottom === 'number' && Number.isFinite(layer.bottom) ? layer.bottom : undefined
  if (right === undefined && left !== undefined && layer.canvas?.width > 0) right = left + layer.canvas.width
  if (bottom === undefined && top !== undefined && layer.canvas?.height > 0) bottom = top + layer.canvas.height
  if (left === undefined || top === undefined || right === undefined || bottom === undefined) return null
  const width = Math.max(0, right - left)
  const height = Math.max(0, bottom - top)
  if (width <= 0 || height <= 0) return null
  return { left, top, right, bottom, width, height }
}

function unionBounds(nodes) {
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const n of nodes) {
    if (!n.bounds) continue
    if (n.bounds.left < left) left = n.bounds.left
    if (n.bounds.top < top) top = n.bounds.top
    if (n.bounds.right > right) right = n.bounds.right
    if (n.bounds.bottom > bottom) bottom = n.bounds.bottom
  }
  if (!Number.isFinite(left) || right <= left || bottom <= top) return null
  return { left, top, right, bottom, width: right - left, height: bottom - top }
}

/**
 * Build top-to-bottom UI layer tree from ag-psd's bottom-to-top `children`.
 * IDs use the original bottom-to-top index path so UI and compositor agree.
 */
export function buildLayerTree(children, prefix = '') {
  if (!Array.isArray(children) || children.length === 0) return []
  const nodes = []
  for (let i = children.length - 1; i >= 0; i--) {
    const layer = children[i]
    const id = prefix === '' ? String(i) : `${prefix}.${i}`
    const isGroup = Array.isArray(layer.children)
    const rawText = typeof layer.text?.text === 'string' ? layer.text.text.replace(/\r/g, '\n').trim() : ''
    const childNodes = isGroup ? buildLayerTree(layer.children, id) : []
    const bounds = isGroup ? unionBounds(childNodes) : ownBoundsOf(layer)
    nodes.push({
      id,
      name: typeof layer.name === 'string' && layer.name !== '' ? layer.name : `Layer ${i + 1}`,
      isGroup,
      isText: rawText !== '',
      text: rawText,
      hasCanvas: Boolean(layer.canvas),
      canvas: layer.canvas ?? null,
      bounds,
      initialVisible: !layer.hidden,
      opacity: normalizeOpacity(layer.opacity),
      blendMode: layer.blendMode ?? 'normal',
      children: childNodes,
    })
  }
  return nodes
}

export function countLayers(nodes) {
  let count = 0
  for (const node of nodes) {
    if (node.isGroup) count += countLayers(node.children)
    else count += 1
  }
  return count
}

export function collectInitialVisibility(nodes, out = {}) {
  for (const node of nodes) {
    out[node.id] = node.initialVisible
    if (node.children.length > 0) collectInitialVisibility(node.children, out)
  }
  return out
}

export function isVisibilityModified(initialMap, currentMap) {
  for (const key of Object.keys(initialMap)) {
    if (Boolean(currentMap[key]) !== Boolean(initialMap[key])) return true
  }
  return false
}

export function findNodeById(nodes, id) {
  for (const node of nodes) {
    if (node.id === id) return node
    if (node.children.length > 0) {
      const hit = findNodeById(node.children, id)
      if (hit) return hit
    }
  }
  return null
}

function ancestorIdsOf(id) {
  const parts = String(id).split('.')
  const out = new Set()
  for (let i = 1; i < parts.length; i++) {
    out.add(parts.slice(0, i).join('.'))
  }
  return out
}

function collectDescendantIds(node, out = new Set()) {
  if (!node) return out
  out.add(node.id)
  for (const child of node.children ?? []) {
    collectDescendantIds(child, out)
  }
  return out
}

/**
 * Photoshop-style Alt/Option+Click solo visibility toggle.
 * If `targetId` is already the only visible leaf/branch, restores `initialMap`;
 * otherwise turns on `targetId` (plus its ancestors & descendants) and hides all else.
 */
export function soloLayerVisibility(tree, targetId, currentMap, initialMap) {
  const target = findNodeById(tree, targetId)
  if (!target) return currentMap
  const keepOn = collectDescendantIds(target)
  const ancestors = ancestorIdsOf(targetId)
  for (const a of ancestors) keepOn.add(a)

  let alreadySolo = true
  for (const key of Object.keys(initialMap)) {
    const expected = keepOn.has(key)
    if (Boolean(currentMap[key]) !== expected) {
      alreadySolo = false
      break
    }
  }
  if (alreadySolo) {
    return { ...initialMap }
  }
  const next = {}
  for (const key of Object.keys(initialMap)) {
    next[key] = keepOn.has(key)
  }
  return next
}

/**
 * Filter layer tree by search query (matches layer name or text content).
 * Preserves groups that match or contain matching descendants.
 */
export function filterLayerTree(nodes, query) {
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) return nodes
  const out = []
  for (const node of nodes) {
    const selfHit =
      node.name.toLowerCase().includes(q) || (node.text && node.text.toLowerCase().includes(q))
    if (node.isGroup) {
      const filteredChildren = filterLayerTree(node.children, q)
      if (selfHit || filteredChildren.length > 0) {
        out.push({ ...node, children: selfHit ? node.children : filteredChildren })
      }
    } else if (selfHit) {
      out.push(node)
    }
  }
  return out
}

/**
 * Detect dummy blank composites (all transparent or all solid black RGB=0)
 * written by PSD writers when no composite image was supplied.
 */
export function isBlankComposite(canvas, createCanvas = defaultCreateCanvas) {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return true
  const sw = Math.min(64, canvas.width)
  const sh = Math.min(64, canvas.height)
  const sample = createCanvas(sw, sh)
  const ctx = sample.getContext('2d')
  if (!ctx) return false
  ctx.clearRect(0, 0, sw, sh)
  ctx.drawImage(canvas, 0, 0, sw, sh)
  const data = ctx.getImageData(0, 0, sw, sh).data
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]
    if (a !== 0 && (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 0)) {
      return false
    }
  }
  return true
}

function defaultCreateCanvas(width, height) {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.floor(width))
  canvas.height = Math.max(1, Math.floor(height))
  return canvas
}

function applyLayerMask(layer, createCanvas) {
  const src = layer.canvas
  const mask = layer.mask
  if (!src || !mask || mask.disabled || !mask.canvas) return src
  const w = src.width
  const h = src.height
  if (w <= 0 || h <= 0) return src

  const tmp = createCanvas(w, h)
  const tctx = tmp.getContext('2d')
  if (!tctx) return src
  tctx.drawImage(src, 0, 0)

  const maskCanvas = createCanvas(w, h)
  const mctx = maskCanvas.getContext('2d')
  if (!mctx) return src
  const fillVal = mask.defaultColor === 0 ? 0 : 255
  mctx.fillStyle = `rgb(${fillVal},${fillVal},${fillVal})`
  mctx.fillRect(0, 0, w, h)
  const dx = (mask.left ?? 0) - (layer.left ?? 0)
  const dy = (mask.top ?? 0) - (layer.top ?? 0)
  mctx.drawImage(mask.canvas, dx, dy)

  const imgData = tctx.getImageData(0, 0, w, h)
  const maskData = mctx.getImageData(0, 0, w, h)
  const px = imgData.data
  const mp = maskData.data
  for (let i = 0; i < px.length; i += 4) {
    px[i + 3] = Math.round((px[i + 3] * mp[i]) / 255)
  }
  tctx.putImageData(imgData, 0, 0)
  return tmp
}

function drawChildrenBottomUp(targetCtx, children, visibilityMap, prefix, width, height, createCanvas) {
  if (!Array.isArray(children)) return
  for (let i = 0; i < children.length; i++) {
    const layer = children[i]
    const id = prefix === '' ? String(i) : `${prefix}.${i}`
    const visible = id in visibilityMap ? Boolean(visibilityMap[id]) : !layer.hidden
    if (!visible) continue

    const opacity = normalizeOpacity(layer.opacity)
    if (opacity <= 0) continue

    if (Array.isArray(layer.children)) {
      const passThrough = (layer.blendMode ?? 'pass through') === 'pass through' && opacity >= 0.999
      if (passThrough) {
        drawChildrenBottomUp(targetCtx, layer.children, visibilityMap, id, width, height, createCanvas)
      } else {
        const groupCanvas = createCanvas(width, height)
        const groupCtx = groupCanvas.getContext('2d')
        if (!groupCtx) continue
        drawChildrenBottomUp(groupCtx, layer.children, visibilityMap, id, width, height, createCanvas)
        targetCtx.save()
        targetCtx.globalAlpha = opacity
        targetCtx.globalCompositeOperation = mapBlendMode(layer.blendMode)
        targetCtx.drawImage(groupCanvas, 0, 0)
        targetCtx.restore()
      }
      continue
    }

    if (!layer.canvas || layer.canvas.width <= 0 || layer.canvas.height <= 0) continue
    const drawable = applyLayerMask(layer, createCanvas)
    targetCtx.save()
    targetCtx.globalAlpha = opacity
    targetCtx.globalCompositeOperation = mapBlendMode(layer.blendMode)
    targetCtx.drawImage(drawable, layer.left ?? 0, layer.top ?? 0)
    targetCtx.restore()
  }
}

/**
 * Composite visible PSD layers onto a fresh canvas in bottom-to-top order.
 */
export function compositePsdLayers(psd, visibilityMap, createCanvas = defaultCreateCanvas) {
  const width = Math.max(1, Math.floor(psd?.width ?? 1))
  const height = Math.max(1, Math.floor(psd?.height ?? 1))
  const out = createCanvas(width, height)
  const ctx = out.getContext('2d')
  if (!ctx) return out
  ctx.clearRect(0, 0, width, height)
  drawChildrenBottomUp(ctx, psd?.children, visibilityMap ?? {}, '', width, height, createCanvas)
  return out
}
