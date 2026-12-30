/**
 * A bot chat message that starts with a coding tool (`@codex fix the login test`) goes straight to that tool: no bot
 * turn runs. The answer is stored as the bot's line for that message. Bot side only; the coding code it uses
 * (`startDirect`, `leadingCodingMention`) knows nothing about bots. The bot hears the result with its next message
 * through the same note any direct run leaves.
 */
import type { OwnerId } from './auth/authenticator.ts'
import type { CodingToolId } from './coding/adapter.ts'
import { DirectError, untilDirectEnds, type DirectInput } from './coding/direct.ts'
import { leadingCodingMention } from './coding/hand-over.ts'
import { withContext } from './coding/slash.ts'
import { AgentsApiRequestError } from './errors.ts'
import type { ExternalRun } from './coding/runs.ts'
import type { AttachedFiles } from './files/ingest.ts'
import { messageNotes } from './room-page.ts'
import { listBots } from './bot-records.ts'
import { appendRoomMessage } from './room-routing.ts'
import type { Store } from './store/store.ts'
import type { Room, RoomMessage } from './types.ts'

export interface RoomDirectDeps {
  store(): Store
  /** The coding tools the owner has signed in to. */
  signedIn(owner: OwnerId): Promise<CodingToolId[]>
  /** The room's current chat for the bot (made when there is none). */
  sessionOf(owner: OwnerId, roomId: string, botId: string): Promise<string>
  /** The coding tool the bot uses as its brain, when it has one. */
  brainOf(owner: OwnerId, botId: string, roomId: string): Promise<{ tool: string; model?: string | null } | undefined>
  /** What the bot remembers, to hand to an agent that starts a new session as its brain; undefined when it keeps no notes. */
  notesOf(owner: OwnerId, botId: string): Promise<string | undefined>
  /** Write what the bot's brain asks into the room while it works; returns what stops it. Absent: only the chat itself shows it. */
  watch?(chat: { owner: OwnerId; roomId: string; botId: string; sessionId: string; replyTo: string }): () => void
  /** Copies the message's files into the chat's workspace; its note names them. Absent: files are left out. */
  attach?(owner: OwnerId, sessionId: string, fileIds: readonly string[]): Promise<AttachedFiles>
  start(input: DirectInput): Promise<ExternalRun>
  /** @returns the run as stored now. */
  reread(owner: OwnerId, sessionId: string, runId: string): Promise<ExternalRun | undefined>
  warn(message: string): void
}

/** @returns the bot line for a finished run: the answer and the files it changed, or why it failed. */
export function runLine(run: ExternalRun): string {
  if (run.status !== 'completed') return `${run.name} did not finish: ${run.error ?? run.status}`
  const lastMessage = [...(run.steps ?? [])].reverse().find(step => step.kind === 'message')?.text
  const answer = run.answer ?? lastMessage ?? `${run.name} finished.`
  const files = (run.changes ?? []).map(change => `- ${change.path} +${String(change.added)} -${String(change.removed)}`)
  return files.length === 0 ? answer : `${answer}\n\nChanged files:\n${files.join('\n')}`
}

export class RoomDirect {
  readonly #deps: RoomDirectDeps

  constructor(deps: RoomDirectDeps) {
    this.#deps = deps
  }

  /**
   * @returns `undefined` when the message is not for a coding tool; otherwise `done`, which ends when the answer is
   * stored (it never rejects: a failure becomes the bot's line). Wrapped so awaiting `handle` does not wait for the run.
   */
  async handle(owner: OwnerId, room: Room, message: RoomMessage): Promise<{ done: Promise<void> } | undefined> {
    const botId = room.member_bot_ids[0]
    if (botId === undefined) return undefined
    const brain = await this.#deps.brainOf(owner, botId, room.id)
    // A bot whose brain is a coding tool sends every plain message to it; a tool that is not ready answers with why.
    if (brain !== undefined) return { done: this.#run(owner, room.id, botId, message.id, { tool: brain.tool as CodingToolId, task: withContext(message.text.trim(), messageNotes(message)), ...(brain.model == null ? {} : { model: brain.model }) }, true, message.files) }
    const mention = await this.#mention(owner, message.text)
    if (mention === undefined) return undefined
    return { done: this.#run(owner, room.id, botId, message.id, mention, false, message.files) }
  }

  async #mention(owner: OwnerId, text: string): Promise<ReturnType<typeof leadingCodingMention>> {
    const tools = await this.#deps.signedIn(owner)
    if (tools.length === 0) return undefined
    return leadingCodingMention(text, tools, (await listBots(this.#deps.store(), owner)).map(bot => bot.handle))
  }

  /** @returns whether `handle` would take the line, without starting anything. */
  async takes(owner: OwnerId, room: Room, message: RoomMessage): Promise<boolean> {
    const botId = room.member_bot_ids[0]
    if (botId === undefined) return false
    if (await this.#deps.brainOf(owner, botId, room.id) !== undefined && !/^\s*\//u.test(message.text)) return true
    return await this.#mention(owner, message.text) !== undefined
  }

  async #run(owner: OwnerId, roomId: string, botId: string, replyTo: string, mention: { tool: CodingToolId; task: string; model?: string }, viaBrain: boolean, files: RoomMessage['files'] = []): Promise<void> {
    let sessionId: string | undefined
    let text: string
    let unwatch: (() => void) | undefined
    let attached: AttachedFiles | undefined
    try {
      sessionId = await this.#deps.sessionOf(owner, roomId, botId)
      // The bot's notes go with the first task of an agent's session in this chat, as background facts.
      const first = (await this.#deps.store().externalRuns.list(owner, sessionId)).every(run => run.provider !== mention.tool)
      const notes = first && viaBrain ? await this.#deps.notesOf(owner, botId).catch(() => undefined) : undefined
      unwatch = this.#deps.watch?.({ owner, roomId, botId, sessionId, replyTo })
      if (files.length > 0) attached = await this.#deps.attach?.(owner, sessionId, files.map(file => file.id))
      const given = notes === undefined || notes === '' ? mention.task : withContext(mention.task, `${notes}\n\n`)
      const task = [given, attached?.note].filter(part => part !== undefined && part !== '').join('\n\n')
      const started = await this.#deps.start({ owner, sessionId, to: mention.tool, task, newSession: false, ...(viaBrain ? { brain: true } : {}), ...(mention.model === undefined ? {} : { model: mention.model }) })
      await attached?.commit()
      attached = undefined
      await untilDirectEnds(started.id)
      const run = await this.#deps.reread(owner, sessionId, started.id)
      text = run === undefined ? `${started.name} finished.` : runLine(run)
    } catch (error) {
      await attached?.rollback()
      const said = error instanceof DirectError || error instanceof AgentsApiRequestError
      text = said ? error.message : 'The coding tool could not be started.'
      if (!said) this.#deps.warn(`room ${roomId} coding mention failed: ${String(error)}`)
    } finally {
      unwatch?.()
    }
    try {
      await appendRoomMessage(this.#deps.store(), owner, roomId, { author: { kind: 'bot', bot_id: botId }, text, session_id: sessionId ?? null, reply_to: replyTo })
    } catch (error) {
      this.#deps.warn(`room ${roomId} coding answer not stored: ${String(error)}`)
    }
  }
}
