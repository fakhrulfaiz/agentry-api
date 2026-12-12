/** Replays: screen recordings of a bot's turns on its desktop computer. Times are unix seconds. */

import type { OwnerId } from '../auth/authenticator.ts'

export interface ReplayRow {
  id: string
  owner: OwnerId
  botId: string
  sessionId: string
  turnId: string
  environmentId: string
  startedAt: number
  durationSeconds: number
  sizeBytes: number
  /** The turn's input, first 80 characters. */
  title: string
  stepsCount: number
  /** `recording` until the turn ends, `ready` once stopped, `failed` when the recording did not finish. */
  state: 'recording' | 'ready' | 'failed'
}

export interface ReplayCollection {
  put(row: ReplayRow): Promise<void>
  /** Ready replays of one bot, newest first. */
  list(owner: OwnerId, botId: string): Promise<ReplayRow[]>
  get(owner: OwnerId, botId: string, id: string): Promise<ReplayRow | undefined>
  delete(owner: OwnerId, botId: string, id: string): Promise<boolean>
  /** Every replay of every owner older than `before` (for the daily sweep). */
  olderThan(before: number): Promise<ReplayRow[]>
  /** Distinct (owner, bot) pairs that have replays. */
  bots(): Promise<Array<{ owner: OwnerId; botId: string }>>
}
