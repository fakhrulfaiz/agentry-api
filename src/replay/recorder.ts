/**
 * Replay: a bot with a desktop computer has its screen recorded while it works. The recording starts at the bot's
 * first desktop tool call of a turn (not for turns that never touch the screen) and stops when the turn ends. The
 * recorder lives in the desktop image (screen server on 127.0.0.1:6081); this file only talks to it with `curl`
 * through the sandbox's exec path. Video and steps stay on the computer (`/home/agent/.agentry-recordings/<id>.mp4`
 * and `<id>.steps.jsonl`); the `replays` table keeps what the list shows.
 */

import { randomBytes } from 'node:crypto'
import { runInEnvd, sq, type EnvdClient } from '@agentry/sandbox/client'
import type { OwnerId } from '../auth/authenticator.ts'
import type { Store } from '../store/store.ts'
import type { ReplayRow } from './types.ts'

export const RECORDINGS_DIR = '/home/agent/.agentry-recordings'
const SCREEN = 'http://127.0.0.1:6081'
const DAY = 86_400
export const MAX_AGE_SECONDS = 7 * DAY
export const MAX_BYTES_PER_BOT = 2 * 1024 * 1024 * 1024

export interface ReplayDeps {
  store: () => Store
  /** The sandbox client of an environment record, or `undefined` when the environment or its sandbox is gone. */
  envdFor: (owner: OwnerId, environmentId: string) => Promise<EnvdClient | undefined>
  /** The running turn of a session: its id and what the person asked (for the list title). */
  turnOf: (sessionId: string) => { turnId: string; text: string } | undefined
  now?: () => number
  warn: (message: string) => void
}

interface Active { replayId: string; owner: OwnerId; botId: string; environmentId: string }

const sh = async (envd: EnvdClient, script: string): Promise<{ code: number; stdout: string; stderr: string }> => runInEnvd(envd, 'agent', script, { timeoutMs: 30_000 })

/** The `curl` that calls the screen server; prints the body, a newline and the HTTP status. */
const post = (path: string): string => `curl -sS -m 20 -X POST -w '\\n%{http_code}' ${sq(`${SCREEN}${path}`)}`

/** @returns the HTTP status and JSON body of what `post` printed. */
function parsePost(stdout: string): { status: number; body: Record<string, unknown> } {
  const cut = stdout.lastIndexOf('\n')
  const status = Number(stdout.slice(cut + 1).trim())
  let body: Record<string, unknown> = {}
  try { body = JSON.parse(stdout.slice(0, cut)) as Record<string, unknown> } catch { /* not JSON */ }
  return { status: Number.isFinite(status) ? status : 0, body }
}

export class ReplayRecorder {
  readonly #deps: ReplayDeps
  readonly #active = new Map<string, Active>()
  readonly #starting = new Map<string, Promise<void>>()
  readonly #pending = new Set<Promise<unknown>>()
  #sweptAt = 0

  constructor(deps: ReplayDeps) {
    this.#deps = deps
  }

  #seconds(): number { return Math.floor((this.#deps.now?.() ?? Date.now()) / 1000) }

  /** Resolves when background work (a stop that was started at a turn's end) has finished; tests await it. */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending])
  }

  /** Whether a recording runs for the session. */
  isRecording(sessionId: string): boolean { return this.#active.has(sessionId) }

  /**
   * A desktop tool is about to run in `sessionId`: start the turn's recording if there is none yet. Resolves once the
   * recording runs (or could not start), so the first action is on tape. Never throws.
   */
  async desktopToolCalled(sessionId: string): Promise<void> {
    if (this.#active.has(sessionId)) return
    const running = this.#starting.get(sessionId)
    if (running !== undefined) return running
    const start = this.#start(sessionId).catch((error: unknown) => { this.#deps.warn(`agents-api: replay did not start: ${error instanceof Error ? error.message : String(error)}`) })
    this.#starting.set(sessionId, start)
    try { await start } finally { this.#starting.delete(sessionId) }
  }

  async #start(sessionId: string): Promise<void> {
    const store = this.#deps.store()
    const row = await store.sessions.get(sessionId, 'any')
    const botId = row?.body?.metadata['bot_id']
    if (row === undefined || botId === undefined || row.environmentId === null) return
    const bot = await store.bots.get(row.ownerId, botId)
    if (bot === undefined || bot.record_screen === false) return
    const envd = await this.#deps.envdFor(row.ownerId, row.environmentId)
    if (envd === undefined) return
    const id = `rpl_${randomBytes(8).toString('hex')}`
    let result = parsePost((await sh(envd, post(`/record/start?id=${id}`))).stdout)
    if (result.status === 409) {
      // A recording was left running (the API restarted mid-turn): close it and start this one.
      await sh(envd, post('/record/stop'))
      result = parsePost((await sh(envd, post(`/record/start?id=${id}`))).stdout)
    }
    if (result.status !== 200) {
      this.#deps.warn(`agents-api: the desktop did not start a recording (HTTP ${String(result.status)})`)
      return
    }
    const turn = this.#deps.turnOf(sessionId)
    this.#active.set(sessionId, { replayId: id, owner: row.ownerId, botId, environmentId: row.environmentId })
    await store.replays.put({
      id, owner: row.ownerId, botId, sessionId, turnId: turn?.turnId ?? '', environmentId: row.environmentId, startedAt: this.#seconds(),
      durationSeconds: 0, sizeBytes: 0, title: (turn?.text ?? '').replace(/\s+/gu, ' ').trim().slice(0, 80), stepsCount: 0, state: 'recording',
    })
  }

  /** The turn of `sessionId` ended: stop its recording (in the background). */
  turnEnded(sessionId: string): void {
    const active = this.#active.get(sessionId)
    if (active === undefined) return
    this.#active.delete(sessionId)
    const work = this.#stop(active).catch((error: unknown) => { this.#deps.warn(`agents-api: replay did not finish: ${error instanceof Error ? error.message : String(error)}`) })
    this.#pending.add(work)
    void work.finally(() => { this.#pending.delete(work) })
  }

  async #stop(active: Active): Promise<void> {
    const store = this.#deps.store()
    const current = await store.replays.get(active.owner, active.botId, active.replayId)
    if (current === undefined) return
    const envd = await this.#deps.envdFor(active.owner, active.environmentId)
    const stopped = envd === undefined ? undefined : parsePost((await sh(envd, post('/record/stop'))).stdout)
    if (envd === undefined || stopped?.status !== 200) {
      await store.replays.put({ ...current, state: 'failed' })
      return
    }
    let steps = 0
    try {
      const text = new TextDecoder().decode(await envd.readFile(`${RECORDINGS_DIR}/${active.replayId}.steps.jsonl`, 'agent'))
      steps = text.split('\n').filter(line => line.trim() !== '').length
    } catch { /* no steps file: a recording with no actions */ }
    await store.replays.put({
      ...current, state: 'ready', stepsCount: steps,
      durationSeconds: Number(stopped.body['duration_seconds'] ?? 0) || 0, sizeBytes: Number(stopped.body['size_bytes'] ?? 0) || 0,
    })
    await this.sweepBot(active.owner, active.botId)
  }

  /** Delete a replay's files on the computer (when it is still there). */
  async deleteFiles(row: ReplayRow): Promise<void> {
    const envd = await this.#deps.envdFor(row.owner, row.environmentId).catch(() => undefined)
    if (envd === undefined) return
    await sh(envd, `rm -f ${sq(`${RECORDINGS_DIR}/${row.id}.mp4`)} ${sq(`${RECORDINGS_DIR}/${row.id}.steps.jsonl`)}`).catch(() => undefined)
  }

  /** Drop a bot's replays older than 7 days, then the oldest while the rest is over 2 GB. */
  async sweepBot(owner: OwnerId, botId: string): Promise<void> {
    const store = this.#deps.store()
    const cutoff = this.#seconds() - MAX_AGE_SECONDS
    const rows = (await store.replays.list(owner, botId)).sort((a, b) => b.startedAt - a.startedAt)
    let total = 0
    for (const row of rows) {
      total += row.sizeBytes
      if (row.startedAt < cutoff || total > MAX_BYTES_PER_BOT) {
        await this.deleteFiles(row)
        await store.replays.delete(owner, botId, row.id)
        total -= row.sizeBytes
      }
    }
  }

  /** The daily sweep (called often; it runs at most once an hour): old replays and failed or abandoned recordings of every bot. */
  async sweep(): Promise<void> {
    const now = this.#deps.now?.() ?? Date.now()
    if (now - this.#sweptAt < 3_600_000) return
    this.#sweptAt = now
    const store = this.#deps.store()
    // Recordings that never finished (a crash) and anything past a week.
    for (const row of await store.replays.olderThan(this.#seconds() - DAY)) {
      if (row.state === 'ready' && row.startedAt >= this.#seconds() - MAX_AGE_SECONDS) continue
      await this.deleteFiles(row)
      await store.replays.delete(row.owner, row.botId, row.id)
    }
    for (const { owner, botId } of await store.replays.bots()) await this.sweepBot(owner, botId)
  }
}
