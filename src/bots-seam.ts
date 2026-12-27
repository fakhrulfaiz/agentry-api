/**
 * The only thing session assembly (`agent-setup.ts`) knows about bots. The bot modules implement it
 * (`bots-mounters.ts`) and the gateway builds it only while the `bots` feature is on, so shared code
 * depends on this interface and never on a bot module.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from './auth/authenticator.ts'
import type { OAIAgent } from './types.ts'

/** What a bot's chat is told about where it runs. */
export interface BotContextInput {
  owner: OwnerId
  agent: OAIAgent
  /** The room this turn belongs to; room context is prompt data only, never a tool or authority. */
  roomContext?: { roomId: string; botId: string } | undefined
  /** The environment the chat runs in, when it is a sandbox. */
  environmentId?: string | undefined
}

/** What the internal maker's tools need. */
export interface BotMakerInput {
  owner: OwnerId
  agent: OAIAgent
  sessionId?: string | undefined
}

export interface BotMounters {
  /** Every tool name `mountMakerTools` may register, so the scope mask knows them. */
  readonly toolNames: readonly string[]
  /** A bot's own prompt context: who it is, who it can ask, the room, its computer. */
  mountContext(agentCtx: Context, input: BotContextInput): Promise<void>
  /** The same context for an agent that answers as the bot and has its own prompt: `said` is the chat so far, without what waits for an answer. */
  brief(input: BotContextInput): Promise<{ about: string[]; said: string | undefined }>
  /** The evolution tools only the internal maker session has. */
  mountMakerTools(scopeCtx: Context, input: BotMakerInput): void
}
