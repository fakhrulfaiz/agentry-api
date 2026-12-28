/**
 * Going back to before a message of the person's: everything that can refuse, then the files, then the marker in the log
 * (`history/rewind.ts`). The message that follows is sent by the caller, with what `carried` kept for it.
 */
import { SessionId } from '@deepseek-ai/dsh-session'
import type { OwnerId } from '../auth/authenticator.ts'
import { brainRoute } from '../coding/chat-brain.ts'
import { HEARD_FLAG, NOTE_FLAG } from '../coding/note-block.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { ATTACHMENT_NOTE_PREFIX } from '../files/note.ts'
import type { TakenBack } from '../history/projector.ts'
import { isSummarised, takeBack } from '../history/rewind.ts'
import { refreshCanvasNote } from '../mount-show-app.ts'
import { baseOf, configOf } from '../session-resource.ts'
import type { SessionIndexRow } from '../store/store.ts'
import type { OAIRewind } from '../types.ts'
import type { GatewayHost } from './host.ts'

type Block = Parameters<typeof import('@deepseek-ai/dsh-llm').createUserMessage>[0]['content'][number]

/** What goes along with the message sent after a rewind. */
export interface Carried {
  /** Notes the model was given with the taken-back messages about things that did happen. */
  notes: Block[]
  /** The attachments of the chosen message: they stay with it. */
  files: Block[]
}

export interface RewindPreview {
  object: 'agent.session.rewind'
  item_id: string
  messages: number
  files: Array<{ path: string; display: string; added: number; deleted: number }>
  total: number
  can_restore: boolean
  reason: null | 'summarised' | 'turn_running' | 'not_supported'
}

const REFUSALS = {
  turn_running: ['turn_running', 'Wait until the chat has finished.'],
  summarised: ['message_summarised', 'This part was summarised, so the chat cannot go back there.'],
  not_supported: ['rewind_unsupported', 'This agent cannot go back in a chat.'],
} as const

export class Rewinds {
  readonly #carried = new Map<string, Carried>()
  readonly #locks = new Map<string, Promise<unknown>>()

  constructor(private readonly host: Pick<GatewayHost, 'changes' | 'ctx' | 'history' | 'isBusy' | 'outside' | 'sessionRegistry' | 'store' | 'usage'>) {}

  /** Runs `work` after what else was asked of this chat's messages. */
  async locked<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#locks.get(sessionId) ?? Promise.resolve()).then(work, work)
    const done = run.catch(() => undefined)
    this.#locks.set(sessionId, done)
    try {
      return await run
    } finally {
      if (this.#locks.get(sessionId) === done) this.#locks.delete(sessionId)
    }
  }

  /** What the last rewind of a chat kept for its next message, once. */
  take(sessionId: string): Carried | undefined {
    const carried = this.#carried.get(sessionId)
    this.#carried.delete(sessionId)
    return carried
  }

  private async read(owner: OwnerId, row: SessionIndexRow, itemId: string): Promise<{ taken: TakenBack; reason: RewindPreview['reason'] } | undefined> {
    const projector = this.host.sessionRegistry.get(row.id)?.projector ?? await this.host.history.fold(baseOf(row))
    const taken = projector.takenFrom(itemId)
    if (taken === undefined) return undefined
    const reason = this.host.outside.refusal(configOf(row).agent, 'files') !== undefined ? 'not_supported'
      : await this.host.isBusy(owner, row.id) ? 'turn_running'
        : isSummarised(await this.host.history.events(row.id), taken.seq) ? 'summarised' : null
    return { taken, reason }
  }

  /** @returns what going back to before `itemId` would take, or `undefined` when the chat has no such message. */
  async preview(owner: OwnerId, row: SessionIndexRow, itemId: string): Promise<RewindPreview | undefined> {
    const found = await this.read(owner, row, itemId)
    if (found === undefined) return undefined
    const { files, total, canRestore } = await this.host.changes.changed(row.id, found.taken.turnIds)
    return { object: 'agent.session.rewind', item_id: itemId, messages: found.taken.messages, files, total, can_restore: canRestore, reason: found.reason }
  }

  /**
   * Everything that can refuse a rewind, the spending limit of the message to come among it.
   * @throws AgentsApiRequestError when it cannot be done.
   */
  async check(owner: OwnerId, row: SessionIndexRow, itemId: string): Promise<TakenBack> {
    const found = await this.read(owner, row, itemId)
    if (found === undefined) throw new AgentsApiRequestError('There is no such message to go back to.', 404, 'resource_not_found')
    if (found.reason !== null) {
      const [code, message] = REFUSALS[found.reason]
      throw new AgentsApiRequestError(message, 409, code)
    }
    const { body } = row
    // A brain answers on the person's own plan.
    if (body == null || brainRoute(body.agent) === undefined) await this.host.usage.checkSession(row.id, { problem: body?.metadata['bot_id'] !== undefined })
    return found.taken
  }

  /**
   * Takes the chat back to before a message; the agent must be live. Files are all put back or nothing changes.
   * @throws AgentsApiRequestError when it cannot be done.
   */
  async goBack(owner: OwnerId, row: SessionIndexRow, rewind: OAIRewind): Promise<void> {
    const sessionId = row.id
    const taken = await this.check(owner, row, rewind.item_id)
    const restore = rewind.restore_files === true
    if (restore) {
      const result = await this.host.changes.restore(sessionId, taken.turnIds, 'undo', rewind.force === true, () => this.host.isBusy(owner, sessionId))
      if (!result.ok) {
        if (result.code === 'files_changed') throw new AgentsApiRequestError('Files changed again after this.', 409, result.code, { files: result.files })
        throw new AgentsApiRequestError(result.code === 'blocked' ? result.reason : REFUSALS.turn_running[1], 409, result.code === 'blocked' ? 'files_blocked' : 'turn_running')
      }
    }
    const left = !restore && (await this.host.changes.changed(sessionId, taken.turnIds)).total > 0

    const agent = this.host.ctx.agents.get(SessionId(sessionId))
    // Nothing is awaited between these checks and the marker: no turn can start in between.
    const status = this.host.sessionRegistry.get(sessionId)?.projector.status
    if (agent === undefined || agent.status !== 'idle' || status === 'in_progress' || status === 'requires_action') throw new AgentsApiRequestError(REFUSALS.turn_running[1], 409, 'turn_running')
    const carried: Carried = { notes: [], files: [] }
    for (const itemId of taken.itemIds) {
      const seq = /^item_msg_(\d+)$/u.exec(itemId)?.[1]
      const event = seq === undefined ? undefined : agent.session.eventAt(Number(seq) as never)
      if (event?.type !== 'user/message') continue
      const { content, source } = event.data as unknown as { content: Array<Block & { text?: string; [NOTE_FLAG]?: boolean; [HEARD_FLAG]?: boolean }>; source: { kind: string } }
      if (source.kind !== 'user') continue
      for (const block of content) {
        if (block[NOTE_FLAG] === true || block[HEARD_FLAG] === true) carried.notes.push(block)
        else if (Number(seq) === taken.seq && (block.type !== 'text' || block.text?.startsWith(ATTACHMENT_NOTE_PREFIX) === true)) carried.files.push(block)
      }
    }
    takeBack(agent.session, taken.seq)
    this.#carried.set(sessionId, carried)
    await this.host.changes.rewound(sessionId, taken.turnIds, left)
    await refreshCanvasNote(sessionId, true).catch((error: unknown) => { this.host.ctx.logger.warn(`agents-api: could not read the canvas of ${sessionId}: ${error instanceof Error ? error.message : String(error)}`) })
  }
}
