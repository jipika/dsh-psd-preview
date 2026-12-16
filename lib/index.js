/**
 * dsh-psd-preview — host half.
 *
 * 1. Registers one authenticated Fetch route on Connection:
 *    GET /api/psd-preview.file?sessionId=…&path=…
 *    Streams raw PSD/PSB bytes in chunks through `workspaceFiles.readBytes`,
 *    supporting large design files (up to `maxFileBytes`, default 256 MiB)
 *    without JSON/RPC base64 overhead, and echoes `stat.version` in response
 *    headers so the sidebar reload / file-watch lifecycle works seamlessly.
 *
 * 2. Registers the bundled `design-to-psd` skill via `ctx.skills.register()`
 *    when the skill registry service is present in the profile.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-psd-preview'
export const inject = ['connection', 'workspaceFiles', 'sessions', 'sandboxPolicy']

export const FILE_PATH = '/api/psd-preview.file'
export const DEFAULT_CHUNK_BYTES = 2 * 1024 * 1024
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024
export const DESIGN_TO_PSD_SKILL_NAME = 'design-to-psd'

const SKILL_DIR = fileURLToPath(new URL('../skills/design-to-psd', import.meta.url))
const LEGACY_SKILL_PREFIX = '~/.dsh/skills/design-to-psd'

export function parseSkillMarkdown(raw, skillDir = SKILL_DIR) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (!match) return null
  const frontmatter = match[1]
  const nameMatch = /^name:\s*(.+?)\s*$/m.exec(frontmatter)
  const descMatch = /^description:\s*(.+?)\s*$/m.exec(frontmatter)
  const skillName = nameMatch?.[1]?.replace(/^['"]|['"]$/g, '').trim() || DESIGN_TO_PSD_SKILL_NAME
  const description = descMatch?.[1]?.replace(/^['"]|['"]$/g, '').trim() || ''
  if (!description) return null
  const normalizedDir = skillDir.replace(/\/+$/, '')
  const body = raw
    .slice(match[0].length)
    .trim()
    .replaceAll(LEGACY_SKILL_PREFIX, normalizedDir)
  return { name: skillName, description, content: body }
}

export function registerDesignToPsdSkill(ctx, skillDir = SKILL_DIR) {
  const skills = ctx?.skills
  if (!skills || typeof skills.register !== 'function') return undefined
  const skillFile = path.join(skillDir, 'SKILL.md')
  if (!fs.existsSync(skillFile)) return undefined
  const parsed = parseSkillMarkdown(fs.readFileSync(skillFile, 'utf8'), skillDir)
  if (!parsed) return undefined
  return skills.register({
    name: parsed.name,
    description: parsed.description,
    source: 'bundled',
    path: skillFile,
    resourceBase: { kind: 'directory', path: skillDir },
    content: parsed.content,
  })
}

function positiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback
}

function coordinates(request) {
  const query = new URL(request.url).searchParams
  const sessionId = query.get('sessionId')
  const path = query.get('path')
  if (typeof sessionId !== 'string' || sessionId === '' || typeof path !== 'string' || path === '') {
    return new Response('sessionId and path are required.', { status: 400 })
  }
  return { sessionId, path }
}

async function scopeFor(ctx, sessionId) {
  const live = ctx.sessions.get(sessionId)?.header
  if (live !== undefined) return { sessionId, workspaceRoot: live.cwd ?? ctx.sandboxPolicy.workspaceRoot }
  let stored
  try {
    stored = await ctx.get?.('sessionPersistence')?.stat?.(sessionId)
  } catch {
    stored = undefined
  }
  const header = stored?.header
  if (header === undefined) return undefined
  return { sessionId, workspaceRoot: header.cwd ?? ctx.sandboxPolicy.workspaceRoot }
}

function failureResponse(error) {
  const code = typeof error === 'object' && error !== null ? error.code : undefined
  if (code === 'workspace-file/not-found') return new Response('PSD file not found.', { status: 404 })
  if (code === 'gateway/bad-request' || code === 'workspace-file/not-regular-file') {
    return new Response('The named path is not a readable file.', { status: 400 })
  }
  if (error instanceof Error) console.error('[dsh-psd-preview] file read failure:', error.message)
  return new Response('The PSD file is unavailable.', { status: 500 })
}

export function createFileHandler(ctx, config = {}) {
  const chunkCap = positiveInt(config?.chunkBytes, DEFAULT_CHUNK_BYTES)
  const maxFileBytes = positiveInt(config?.maxFileBytes, DEFAULT_MAX_FILE_BYTES)

  return async function handleFile(request) {
    const params = coordinates(request)
    if (params instanceof Response) return params

    try {
      const scope = await scopeFor(ctx, params.sessionId)
      if (scope === undefined) return new Response('Session not found.', { status: 404 })

      const stat = await ctx.workspaceFiles.stat(scope, params.path, request.signal)
      const size = typeof stat?.bytes === 'number' && stat.bytes >= 0 ? stat.bytes : 0
      const version = typeof stat?.version === 'string' ? stat.version : ''

      if (size > maxFileBytes) {
        return Response.json(
          { code: 'too-large', size, limit: maxFileBytes },
          { status: 413, headers: { 'cache-control': 'no-store' } }
        )
      }

      const headers = {
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        'cache-control': 'no-store',
        'x-dsh-file-version': version,
        'x-dsh-file-size': String(size),
      }

      if (size === 0) {
        return new Response(new Uint8Array(0), { status: 200, headers })
      }

      let offset = 0
      let cancelled = false
      const stream = new ReadableStream({
        async pull(controller) {
          if (cancelled || request.signal?.aborted) {
            controller.close()
            return
          }
          if (offset >= size) {
            controller.close()
            return
          }
          try {
            const length = Math.min(chunkCap, size - offset)
            const result = await ctx.workspaceFiles.readBytes(
              scope,
              params.path,
              { range: { offset, length } },
              request.signal
            )
            const chunk = result?.data instanceof Uint8Array
              ? result.data
              : new Uint8Array(result?.data ?? 0)
            if (chunk.byteLength === 0) {
              controller.close()
              return
            }
            offset += chunk.byteLength
            controller.enqueue(chunk)
            if (offset >= size) controller.close()
          } catch (err) {
            controller.error(err)
          }
        },
        cancel() {
          cancelled = true
        },
      })

      return new Response(stream, { status: 200, headers })
    } catch (error) {
      request.signal?.throwIfAborted?.()
      return failureResponse(error)
    }
  }
}

export function apply(ctx, config = {}) {
  const handleFile = createFileHandler(ctx, config)
  ctx.connection.fetch.register({
    path: FILE_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: handleFile,
  })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], (sub) => {
      registerDesignToPsdSkill(sub)
    })
  } else if (ctx.skills) {
    registerDesignToPsdSkill(ctx)
  }
}
