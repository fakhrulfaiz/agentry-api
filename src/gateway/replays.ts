/** `/agents/bots/{id}/replays`: the screen recordings of a bot's turns on its desktop computer. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { getBot } from '../bot-records.ts'
import { json, notFound } from '../http.ts'
import { RECORDINGS_DIR, type ReplayRecorder } from '../replay/recorder.ts'
import type { ReplayRow } from '../replay/types.ts'
import type { Store } from '../store/store.ts'
import type { EnvdClient } from '@agentry/sandbox/client'

export interface ReplayRoutesDeps {
  store: () => Store
  recorder: ReplayRecorder
  envdFor: (owner: OwnerId, environmentId: string) => Promise<EnvdClient | undefined>
  now?: () => number
}

const VIDEO_TTL_MS = 60_000

/** The wire object of one replay. */
export function replayWire(row: ReplayRow): Record<string, unknown> {
  return { id: row.id, session_id: row.sessionId, turn_id: row.turnId, started_at: row.startedAt, duration_seconds: row.durationSeconds, size_bytes: row.sizeBytes, title: row.title, steps_count: row.stepsCount }
}

function gone(res: ServerResponse): void {
  json(res, 410, { error: { type: 'invalid_request_error', code: 'replay_gone', message: 'This replay is gone: the computer it was recorded on no longer exists.' } })
}

/** Parse one `Range: bytes=a-b` (or `a-` or `-n`) against a file of `size` bytes. @returns the inclusive range, `'invalid'` when it cannot be met, or `undefined` for no usable header. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | undefined {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header?.trim() ?? '')
  if (match === null || (match[1] === '' && match[2] === '')) return undefined
  let start: number
  let end: number
  if (match[1] === '') {
    const last = Number(match[2])
    if (last === 0) return 'invalid'
    start = Math.max(0, size - last)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  if (start >= size || start > end) return 'invalid'
  return { start, end }
}

export class ReplayRoutes {
  readonly #deps: ReplayRoutesDeps
  /** A recently read video, so the seek requests of one player do not each read the whole file again. */
  readonly #videos = new Map<string, { bytes: Uint8Array; expires: number }>()

  constructor(deps: ReplayRoutesDeps) {
    this.#deps = deps
  }

  async #replay(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<ReplayRow | undefined> {
    const botId = params['bot_id'] ?? ''
    if (await getBot(this.#deps.store(), owner, botId) === undefined) { notFound(res, `Bot "${botId}" not found`); return undefined }
    const row = await this.#deps.store().replays.get(owner, botId, params['replay_id'] ?? '')
    if (row === undefined || row.state !== 'ready') { notFound(res, `Replay "${params['replay_id'] ?? ''}" not found`); return undefined }
    return row
  }

  async list(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<void> {
    const botId = params['bot_id'] ?? ''
    if (await getBot(this.#deps.store(), owner, botId) === undefined) { notFound(res, `Bot "${botId}" not found`); return }
    json(res, 200, { object: 'list', data: (await this.#deps.store().replays.list(owner, botId)).map(replayWire) })
  }

  async #read(res: ServerResponse, row: ReplayRow, file: string): Promise<Uint8Array | undefined> {
    const envd = await this.#deps.envdFor(row.owner, row.environmentId)
    if (envd === undefined) { gone(res); return undefined }
    try {
      return await envd.readFile(`${RECORDINGS_DIR}/${file}`, 'agent')
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : ''
      if (/\b404\b|not found|no such/iu.test(message)) gone(res)
      else json(res, 502, { error: { type: 'server_error', code: 'sandbox_unreachable', message: 'The computer could not be reached to read this replay. Try again when it is running.' } })
      return undefined
    }
  }

  async video(req: IncomingMessage, res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<void> {
    const row = await this.#replay(res, owner, params)
    if (row === undefined) return
    const now = this.#deps.now?.() ?? Date.now()
    for (const [key, entry] of this.#videos) if (entry.expires < now) this.#videos.delete(key)
    let bytes = this.#videos.get(row.id)?.bytes
    if (bytes === undefined) {
      bytes = await this.#read(res, row, `${row.id}.mp4`)
      if (bytes === undefined) return
      this.#videos.set(row.id, { bytes, expires: now + VIDEO_TTL_MS })
      while (this.#videos.size > 2) this.#videos.delete(this.#videos.keys().next().value as string)
    }
    const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' }
    const range = parseRange(req.headers['range'], bytes.length)
    if (range === 'invalid') { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${String(bytes.length)}` }); res.end(); return }
    if (range === undefined) {
      res.writeHead(200, { ...headers, 'Content-Length': String(bytes.length) })
      res.end(req.method === 'HEAD' ? undefined : Buffer.from(bytes))
      return
    }
    const part = bytes.subarray(range.start, range.end + 1)
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${String(range.start)}-${String(range.end)}/${String(bytes.length)}`, 'Content-Length': String(part.length) })
    res.end(req.method === 'HEAD' ? undefined : Buffer.from(part))
  }

  async steps(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<void> {
    const row = await this.#replay(res, owner, params)
    if (row === undefined) return
    const bytes = await this.#read(res, row, `${row.id}.steps.jsonl`)
    if (bytes === undefined) return
    const data: unknown[] = []
    for (const line of new TextDecoder().decode(bytes).split('\n')) {
      if (line.trim() === '') continue
      try { data.push(JSON.parse(line)) } catch { /* a torn last line */ }
    }
    json(res, 200, { data })
  }

  async delete(res: ServerResponse, owner: OwnerId, params: Record<string, string>): Promise<void> {
    const row = await this.#replay(res, owner, params)
    if (row === undefined) return
    await this.#deps.recorder.deleteFiles(row)
    await this.#deps.store().replays.delete(owner, row.botId, row.id)
    this.#videos.delete(row.id)
    json(res, 200, { id: row.id, object: 'agent.replay.deleted', deleted: true })
  }
}
