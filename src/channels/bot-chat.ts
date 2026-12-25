/**
 * A channel account (Telegram, Slack, ...) paired with a bot talks in that bot's own chat: the latest one, the same
 * the web app shows. An account with no agent chosen, or with the built-in Agentry, talks to the crowned Agentry bot.
 */
import { AGENTRY_BOT_ID } from '../agent-kind.ts'
import { ensureAgentryBot } from '../agentry-bot.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import { getBot } from '../bot-records.ts'
import { AGENTRY_AGENT_ID } from '../builtin-agents.ts'
import type { RoomDirect } from '../room-direct.ts'
import { appendRoomMessage, createRoom, ensureBotChat, listRoomMessages, titleRoom } from '../room-routing.ts'
import type { RoomTurnsLike } from '../room-turns.ts'
import type { Store } from '../store/store.ts'
import type { RoomMessage } from '../types.ts'

export interface ChannelBotChatDeps {
  store(): Store
  /** Absent while bots are off. */
  turns(): RoomTurnsLike | undefined
  direct(): RoomDirect | undefined
  defaultModel(): string
  /** How often a chat at work is looked at again (default 500 ms). */
  pollMs?: number
}

function parsed(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/** @returns a bot line as plain words for a channel; undefined for an approval, which is posted as a card. */
function words(line: RoomMessage): string | undefined {
  if (line.role === 'approval') return undefined
  if (line.role === 'app') return `Made in Agentry: ${String(parsed(line.text)['title'] ?? 'an app')}`
  if (line.role === 'files') {
    const files = parsed(line.text)['files']
    const names = (Array.isArray(files) ? files as Array<{ path?: unknown }> : []).map(file => String(file.path ?? '').split('/').at(-1)).filter(Boolean)
    return names.length === 0 ? undefined : `Files in Agentry: ${names.join(', ')}`
  }
  if (line.role === 'site') {
    const url = parsed(line.text)['url']
    return typeof url === 'string' ? url : undefined
  }
  return line.text
}

export class ChannelBotChats {
  readonly #deps: ChannelBotChatDeps

  constructor(deps: ChannelBotChatDeps) {
    this.#deps = deps
  }

  /** @returns the bot an account talks to, or undefined for a plain agent and while bots are off. */
  async botOf(owner: OwnerId, agentId: string | null): Promise<string | undefined> {
    if (this.#deps.turns() === undefined) return undefined
    if (agentId === null || agentId === AGENTRY_AGENT_ID || agentId === AGENTRY_BOT_ID) {
      return (await ensureAgentryBot(this.#deps.store(), owner, this.#deps.defaultModel())).id
    }
    return (await getBot(this.#deps.store(), owner, agentId))?.id
  }

  /** Starts another chat with the bot, which becomes its latest; a latest chat with nothing in it is kept. */
  async startNew(owner: OwnerId, botId: string): Promise<void> {
    const store = this.#deps.store()
    const { room, created } = await ensureBotChat(store, owner, botId)
    if (created || (await listRoomMessages(store, owner, room.id, 1)).length === 0) return
    await createRoom(store, owner, { member_bot_ids: [botId] })
  }

  /**
   * Writes the message into the bot's latest chat, runs the turn and waits for it.
   * @param onSession - told the session the turn runs in before it starts, so its approvals can be followed.
   * @returns what the bot answered, one entry per message to post.
   */
  async send(owner: OwnerId, botId: string, text: string, onSession?: (sessionId: string) => void | Promise<void>): Promise<string[]> {
    const store = this.#deps.store()
    const turns = this.#deps.turns()
    if (turns === undefined) throw new Error('bots are off')
    const { room } = await ensureBotChat(store, owner, botId)
    const message = await appendRoomMessage(store, owner, room.id, { author: { kind: 'you' }, text })
    if (message === undefined) throw new Error(`chat ${room.id} is gone`)
    await titleRoom(store, owner, room.id, text)
    while (turns.isRunning(room.id)) await new Promise(resolve => setTimeout(resolve, this.#deps.pollMs ?? 500))
    const sessionId = await turns.sessionOf?.(owner, room.id, botId)
    if (sessionId !== undefined) await onSession?.(sessionId)
    const direct = await this.#deps.direct()?.handle(owner, room, message)
    await (direct === undefined ? turns.run(owner, room.id, botId, message.id) : direct.done)
    return (await listRoomMessages(store, owner, room.id))
      .filter(line => line.reply_to === message.id && line.author.kind === 'bot')
      .flatMap(line => words(line) ?? [])
  }
}
