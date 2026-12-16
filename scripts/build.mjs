#!/usr/bin/env node
/**
 * Build script for dsh-psd-preview.
 *
 * Produces zero-runtime-dependency prebuilt artifacts:
 *   - lib/index.js  (host ESM plugin)
 *   - lib/client.js (browser module wrapped in window.__ModuleLoader__.load)
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const LIB_DIR = path.join(ROOT, 'lib')
const HOME = os.homedir()

const require = createRequire(import.meta.url)
const ESBUILD_CANDIDATES = [
  process.env.ESBUILD_PATH,
  'esbuild',
  path.join(HOME, '.dsh/local-plugins/dsh-commandcode-go/node_modules/esbuild'),
].filter(Boolean)
const AG_PSD_NODE_MODULES =
  process.env.AG_PSD_NODE_MODULES ||
  (fs.existsSync(path.join(ROOT, 'node_modules/ag-psd'))
    ? path.join(ROOT, 'node_modules')
    : path.join(HOME, '.dsh/skills/design-to-psd/node_modules'))

function loadEsbuild() {
  for (const candidate of ESBUILD_CANDIDATES) {
    try {
      return require(candidate)
    } catch {}
  }
  throw new Error('Could not locate esbuild. Install esbuild or update ESBUILD_CANDIDATES.')
}

async function main() {
  const esbuild = loadEsbuild()
  fs.mkdirSync(LIB_DIR, { recursive: true })

  // 1. Host half: copy pure ESM module directly (zero deps)
  fs.copyFileSync(path.join(ROOT, 'src/host.js'), path.join(LIB_DIR, 'index.js'))

  // 2. Client half: bundle src/client.js + tree-shaken ag-psd reader, keep `react` external
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/client.js')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    external: ['react'],
    nodePaths: [AG_PSD_NODE_MODULES],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  })

  const body = result.outputFiles[0].text
  const wrapped = [
    'window.__ModuleLoader__.load({',
    '  id: "dsh-psd-preview",',
    '  factory: (require) => {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    body,
    '    return module.exports;',
    '  }',
    '});',
    '',
  ].join('\n')

  const clientOut = path.join(LIB_DIR, 'client.js')
  fs.writeFileSync(clientOut, wrapped, 'utf8')

  const hostBytes = fs.statSync(path.join(LIB_DIR, 'index.js')).size
  const clientBytes = fs.statSync(clientOut).size
  console.log(`Built dsh-psd-preview:`)
  console.log(`  lib/index.js  ${(hostBytes / 1024).toFixed(1)} KB`)
  console.log(`  lib/client.js ${(clientBytes / 1024).toFixed(1)} KB`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
