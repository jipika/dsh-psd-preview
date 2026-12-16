import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFileHandler, FILE_PATH, DESIGN_TO_PSD_SKILL_NAME, parseSkillMarkdown, registerDesignToPsdSkill, apply } from '../lib/index.js'

function makeMockCtx({ bytes = new Uint8Array(), version = 'v1', live = true, statErr = null } = {}) {
  const calls = []
  const ctx = {
    sandboxPolicy: { workspaceRoot: '/workspace' },
    sessions: {
      get(id) {
        if (!live || id !== 'sess-1') return undefined
        return { header: { cwd: '/workspace/proj' } }
      },
    },
    get(service) {
      if (service === 'sessionPersistence') {
        return {
          async stat(id) {
            if (id === 'sess-stored') return { header: { cwd: '/workspace/stored' } }
            return undefined
          },
        }
      }
      return undefined
    },
    workspaceFiles: {
      async stat(scope, filePath) {
        calls.push({ op: 'stat', scope, filePath })
        if (statErr) throw statErr
        return { bytes: bytes.byteLength, version }
      },
      async readBytes(scope, filePath, opts) {
        const { offset, length } = opts.range
        calls.push({ op: 'readBytes', scope, filePath, offset, length })
        return { data: bytes.subarray(offset, offset + length) }
      },
    },
    connection: {
      fetch: {
        routes: [],
        register(spec) {
          this.routes.push(spec)
        },
      },
    },
  }
  return { ctx, calls }
}

test('apply registers GET /api/psd-preview.file route', () => {
  const { ctx } = makeMockCtx()
  apply(ctx)
  assert.equal(ctx.connection.fetch.routes.length, 1)
  assert.equal(ctx.connection.fetch.routes[0].path, FILE_PATH)
  assert.deepEqual(ctx.connection.fetch.routes[0].methods, ['GET'])
})

test('returns 400 when sessionId or path missing', async () => {
  const { ctx } = makeMockCtx()
  const handle = createFileHandler(ctx)
  const r1 = await handle(new Request('http://localhost/api/psd-preview.file?sessionId=sess-1'))
  assert.equal(r1.status, 400)
  const r2 = await handle(new Request('http://localhost/api/psd-preview.file?path=/a.psd'))
  assert.equal(r2.status, 400)
})

test('returns 404 for unknown session', async () => {
  const { ctx } = makeMockCtx()
  const handle = createFileHandler(ctx)
  const r = await handle(new Request('http://localhost/api/psd-preview.file?sessionId=nope&path=/a.psd'))
  assert.equal(r.status, 404)
})

test('streams multi-chunk binary identically and returns version/size headers', async () => {
  const payload = new Uint8Array(1024 * 5 + 37)
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
  const { ctx, calls } = makeMockCtx({ bytes: payload, version: 'etag-42' })
  const handle = createFileHandler(ctx, { chunkBytes: 2048 })

  const res = await handle(new Request('http://localhost/api/psd-preview.file?sessionId=sess-1&path=/tmp/test.psd'))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-dsh-file-version'), 'etag-42')
  assert.equal(res.headers.get('x-dsh-file-size'), String(payload.length))
  assert.equal(res.headers.get('content-length'), String(payload.length))

  const received = new Uint8Array(await res.arrayBuffer())
  assert.deepEqual(received, payload)
  const readCalls = calls.filter((c) => c.op === 'readBytes')
  assert.equal(readCalls.length, 3)
})

test('falls back to persisted session scope', async () => {
  const payload = new Uint8Array([0x38, 0x42, 0x50, 0x53])
  const { ctx } = makeMockCtx({ bytes: payload, live: false })
  const handle = createFileHandler(ctx)
  const res = await handle(new Request('http://localhost/api/psd-preview.file?sessionId=sess-stored&path=/x.psd'))
  assert.equal(res.status, 200)
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), payload)
})

test('returns 413 JSON when file exceeds maxFileBytes', async () => {
  const payload = new Uint8Array(500)
  const { ctx } = makeMockCtx({ bytes: payload })
  const handle = createFileHandler(ctx, { maxFileBytes: 100 })
  const res = await handle(new Request('http://localhost/api/psd-preview.file?sessionId=sess-1&path=/big.psd'))
  assert.equal(res.status, 413)
  const body = await res.json()
  assert.equal(body.code, 'too-large')
  assert.equal(body.size, 500)
  assert.equal(body.limit, 100)
})

test('maps workspace-file errors to 404 and 400', async () => {
  const err404 = Object.assign(new Error('missing'), { code: 'workspace-file/not-found' })
  const r404 = await createFileHandler(makeMockCtx({ statErr: err404 }).ctx)(
    new Request('http://localhost/api/psd-preview.file?sessionId=sess-1&path=/missing.psd')
  )
  assert.equal(r404.status, 404)

  const err400 = Object.assign(new Error('dir'), { code: 'workspace-file/not-regular-file' })
  const r400 = await createFileHandler(makeMockCtx({ statErr: err400 }).ctx)(
    new Request('http://localhost/api/psd-preview.file?sessionId=sess-1&path=/dir')
  )
  assert.equal(r400.status, 400)
})

test('apply registers bundled design-to-psd skill with resolved script paths', () => {
  const { ctx } = makeMockCtx()
  const registered = []
  ctx.skills = {
    register(spec) {
      registered.push(spec)
      return () => {}
    },
  }
  ctx.inject = (deps, cb) => {
    if (deps.includes('skills')) cb(ctx)
  }

  apply(ctx)
  assert.equal(registered.length, 1)
  const spec = registered[0]
  assert.equal(spec.name, DESIGN_TO_PSD_SKILL_NAME)
  assert.equal(spec.source, 'bundled')
  assert.ok(spec.description.includes('PSD'))
  assert.equal(spec.resourceBase?.kind, 'directory')
  const expectedSkillDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../skills/design-to-psd')
  assert.equal(spec.resourceBase.path, expectedSkillDir)
  assert.ok(spec.content.includes(`${expectedSkillDir}/scripts/html-to-psd.mjs`))
  assert.ok(!spec.content.includes('~/.dsh/skills/design-to-psd'))
})

test('registerDesignToPsdSkill safely no-ops when skills service is absent', () => {
  const { ctx } = makeMockCtx()
  assert.equal(registerDesignToPsdSkill(ctx), undefined)
  assert.equal(parseSkillMarkdown('no frontmatter here'), null)
})
