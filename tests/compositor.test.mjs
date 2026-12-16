import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLayerTree,
  collectInitialVisibility,
  compositePsdLayers,
  countLayers,
  filterLayerTree,
  isVisibilityModified,
  mapBlendMode,
  normalizeOpacity,
  soloLayerVisibility,
} from '../src/compositor.js'

test('mapBlendMode and normalizeOpacity handle PSD values safely', () => {
  assert.equal(mapBlendMode('normal'), 'source-over')
  assert.equal(mapBlendMode('multiply'), 'multiply')
  assert.equal(mapBlendMode('color dodge'), 'color-dodge')
  assert.equal(mapBlendMode('unknown mode'), 'source-over')
  assert.equal(normalizeOpacity(undefined), 1)
  assert.equal(normalizeOpacity(0.5), 0.5)
  assert.equal(normalizeOpacity(128), 128 / 255)
})

test('buildLayerTree reverses bottom-to-top PSD order and preserves stable IDs', () => {
  const psdChildren = [
    { name: 'Background', hidden: false, opacity: 1, canvas: { width: 10, height: 10 } },
    {
      name: 'Header',
      hidden: false,
      opacity: 1,
      children: [
        { name: 'Bar', hidden: false, opacity: 0.8, canvas: { width: 10, height: 2 } },
        { name: 'Title', hidden: true, opacity: 1, text: { text: 'Hello\rWorld' }, canvas: { width: 8, height: 2 } },
      ],
    },
  ]

  const tree = buildLayerTree(psdChildren)
  assert.equal(tree.length, 2)
  assert.equal(tree[0].name, 'Header')
  assert.equal(tree[0].id, '1')
  assert.equal(tree[0].children[0].name, 'Title')
  assert.equal(tree[0].children[0].id, '1.1')
  assert.equal(tree[0].children[0].isText, true)
  assert.equal(tree[0].children[0].text, 'Hello\nWorld')
  assert.equal(tree[0].children[0].initialVisible, false)
  assert.equal(tree[1].name, 'Background')
  assert.equal(tree[1].id, '0')
  assert.equal(countLayers(tree), 3)

  const init = collectInitialVisibility(tree)
  assert.deepEqual(init, { '1': true, '1.1': false, '1.0': true, '0': true })
  assert.equal(isVisibilityModified(init, { ...init }), false)
  assert.equal(isVisibilityModified(init, { ...init, '1.1': true }), true)
})

test('compositePsdLayers draws bottom-to-top and skips hidden layers/groups', () => {
  const draws = []
  const fakeCreateCanvas = (w, h) => {
    const ops = []
    return {
      width: w,
      height: h,
      ops,
      getContext() {
        const ctx = {
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
          save() {},
          restore() {},
          clearRect() {},
          drawImage(src, x, y) {
            draws.push({
              tag: src.tag ?? 'group-canvas',
              x,
              y,
              alpha: ctx.globalAlpha,
              mode: ctx.globalCompositeOperation,
            })
          },
        }
        return ctx
      },
    }
  }

  const psd = {
    width: 100,
    height: 100,
    children: [
      { name: 'Bg', left: 0, top: 0, opacity: 1, canvas: { tag: 'bg', width: 100, height: 100 } },
      {
        name: 'Group',
        opacity: 0.5,
        blendMode: 'multiply',
        children: [
          { name: 'ChildA', left: 10, top: 20, opacity: 1, canvas: { tag: 'childA', width: 20, height: 20 } },
          { name: 'ChildB', left: 30, top: 40, opacity: 1, hidden: true, canvas: { tag: 'childB', width: 20, height: 20 } },
        ],
      },
    ],
  }

  // Initial visibility: Bg + Group(ChildA) visible, ChildB hidden
  const vis = { '0': true, '1': true, '1.0': true, '1.1': false }
  compositePsdLayers(psd, vis, fakeCreateCanvas)
  assert.deepEqual(draws, [
    { tag: 'bg', x: 0, y: 0, alpha: 1, mode: 'source-over' },
    { tag: 'childA', x: 10, y: 20, alpha: 1, mode: 'source-over' },
    { tag: 'group-canvas', x: 0, y: 0, alpha: 0.5, mode: 'multiply' },
  ])

  // Hide whole group -> only Bg drawn
  draws.length = 0
  compositePsdLayers(psd, { ...vis, '1': false }, fakeCreateCanvas)
  assert.deepEqual(draws, [{ tag: 'bg', x: 0, y: 0, alpha: 1, mode: 'source-over' }])
})

test('soloLayerVisibility isolates target + ancestors and toggles back to initial', () => {
  const tree = buildLayerTree([
    { name: 'Bg', left: 0, top: 0, right: 100, bottom: 100, canvas: { width: 100, height: 100 } },
    {
      name: 'Group',
      children: [
        { name: 'Card', left: 10, top: 10, right: 50, bottom: 40, canvas: { width: 40, height: 30 } },
        { name: 'Title', left: 15, top: 15, right: 45, bottom: 30, text: { text: 'Promo Banner' } },
      ],
    },
  ])
  assert.deepEqual(tree[0].bounds, { left: 10, top: 10, right: 50, bottom: 40, width: 40, height: 30 })

  const init = collectInitialVisibility(tree)
  const soloed = soloLayerVisibility(tree, '1.0', init, init)
  assert.deepEqual(soloed, { '0': false, '1': true, '1.0': true, '1.1': false })

  const restored = soloLayerVisibility(tree, '1.0', soloed, init)
  assert.deepEqual(restored, init)

  const filtered = filterLayerTree(tree, 'promo')
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].name, 'Group')
  assert.equal(filtered[0].children.length, 1)
  assert.equal(filtered[0].children[0].name, 'Title')
})
