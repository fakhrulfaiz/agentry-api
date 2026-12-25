/** The bot side of `BotMounters` (`bots-seam.ts`): prompt context for a bot's chat and the maker's tools. */
import type { Context } from '@deepseek-ai/cordis'
import type { OwnerId } from './auth/authenticator.ts'
import { mountBotComputerNote } from './bot-computer.ts'
import { botContactsText, resolveBotContacts } from './bot-contacts.ts'
import { listDepartments } from './bot-departments.ts'
import { BotInputError, getBot } from './bot-records.ts'
import type { BotContextInput, BotMakerInput, BotMounters } from './bots-seam.ts'
import { learningOf } from './learning-settings.ts'
import { BOT_TOOL_NAMES, mountBotTools, type RoomScheduleInput } from './mount-bot-tools.ts'
import { mountBotContacts, mountBotSelfInstructions, mountRoomInstructions } from './mount-bot-social.ts'
import { getRoom, listRoomMessages } from './room-routing.ts'
import type { LearningBackend } from './self-learning/contract.ts'
import type { Store } from './store/store.ts'

/** What the bot mounters need from the host. */
export interface BotMountersHost {
  ctx: Context
  store: Store
  /** Create a schedule whose run delivers its result into a bot room (maker tool only). */
  createRoomSchedule?: ((owner: OwnerId, input: RoomScheduleInput) => Promise<{ id: string }>) | undefined
  /** The "Your computer" text for a bot chat on the bot's own computer; `undefined` when it does not apply. */
  botComputerNote?: ((owner: OwnerId, botId: string, roomId: string | undefined, environmentId: string) => Promise<string | undefined>) | undefined
}

/** What a `files` or `site` line handed over, in words. */
function describeDelivery(role: 'files' | 'site', text: string): string {
  try {
    const body = JSON.parse(text) as { files?: Array<{ path: string }>; url?: string }
    return role === 'files' ? `delivered ${(body.files ?? []).map(file => file.path).join(', ')}` : `published ${body.url ?? 'a site'}`
  } catch {
    return role === 'files' ? 'delivered files' : 'published a site'
  }
}

/**
 * Read the room context a bot turn sees. `mountRoomInstructions` bounds the
 * transcript itself; the text is maker-independent room data, not harness text.
 */
async function roomContextFor(host: BotMountersHost, owner: OwnerId, roomId: string): Promise<Parameters<typeof mountRoomInstructions>[1] | undefined> {
  const room = await getRoom(host.store, owner, roomId)
  if (room === undefined) return undefined
  const messages = await listRoomMessages(host.store, owner, roomId)
  const transcript = messages.map((message) => {
    if (message.author.kind === 'you') return `You: ${message.text}`
    // A mini app's HTML is not words to the model: name it.
    if (message.role === 'app') {
      let title = 'an app'
      try { title = String((JSON.parse(message.text) as { title?: unknown }).title ?? title) } catch { /* keep the generic name */ }
      return `Bot: [showed the mini app "${title}"]`
    }
    if (message.role === 'files' || message.role === 'site') return `Bot: [${describeDelivery(message.role, message.text)}]`
    return `Bot: ${message.text}`
  })
  return { transcript }
}

/**
 * Copy the source agent's active learned notes into the bot. The maker never writes harness text:
 * each note goes through the reviewed learning backend, scoped to the bot as its new owner.
 */
async function seedBotMemory(host: BotMountersHost, owner: OwnerId, sourceAgentId: string, botId: string, sessionId: string | undefined, model: string): Promise<{ notes: number }> {
  const source = await host.store.agents.get(owner, sourceAgentId)
  const bot = await host.store.agents.get(owner, botId)
  if (source === undefined) throw new BotInputError(`agent "${sourceAgentId}" not found`)
  if (bot === undefined) throw new BotInputError(`bot "${botId}" not found`)
  const sourceLearning = learningOf(source)
  const botLearning = learningOf(bot)
  if (!sourceLearning.enabled || !botLearning.enabled) return { notes: 0 }
  const get = (host.ctx as { get?: (name: string, strict?: boolean) => unknown }).get
  let backend: LearningBackend | undefined
  if (get !== undefined) {
    try { backend = get.call(host.ctx, 'learningBackend', false) as LearningBackend | undefined } catch { backend = undefined }
  }
  if (backend === undefined) throw new BotInputError('the learning service is not available')
  const principal = { kind: 'owner' as const, id: owner as string, agentId: sourceAgentId }
  const sourceTarget = { agentId: sourceAgentId, memory: sourceLearning.memory, autoApprove: sourceLearning.auto_approve }
  const botTarget = { agentId: botId, memory: botLearning.memory, autoApprove: botLearning.auto_approve }
  const rows = await backend.listNotes(principal, sourceTarget)
  const active = rows.filter(row => row.status === 'active' && (row.kind === 'user' || row.kind === 'work'))
  for (const row of active) {
    await backend.stageNote(principal, {
      kind: row.kind,
      content: row.content,
      provenance: { sessionId: sessionId ?? '', model, at: new Date().toISOString(), trigger: 'user' },
    }, botTarget)
  }
  return { notes: active.length }
}

/** Build the bot mounters session assembly uses while the `bots` feature is on. */
export function createBotMounters(host: BotMountersHost): BotMounters {
  return {
    toolNames: BOT_TOOL_NAMES,
    async mountContext(agentCtx: Context, input: BotContextInput): Promise<void> {
      const { owner, agent } = input
      mountBotSelfInstructions(agentCtx, agent.id, agent.name)
      const profile = await getBot(host.store, owner, agent.id)
      const departments = await listDepartments(host.store, owner)
      const contacts = await resolveBotContacts(host.store, owner, agent.id, agent.model ?? undefined)
      mountBotContacts(agentCtx, botContactsText({
        callerName: agent.name ?? 'a bot',
        callerDepartment: departments.find(row => row.id === profile?.department_id)?.name ?? null,
        contacts,
      }))
      if (input.roomContext !== undefined) {
        const context = await roomContextFor(host, owner, input.roomContext.roomId)
        if (context !== undefined) mountRoomInstructions(agentCtx, context)
        if (input.environmentId !== undefined && host.botComputerNote !== undefined) {
          const note = await host.botComputerNote(owner, agent.id, input.roomContext.roomId, input.environmentId)
          if (note !== undefined) mountBotComputerNote(agentCtx, note)
        }
      }
    },
    mountMakerTools(scopeCtx: Context, input: BotMakerInput): void {
      const { owner, agent, sessionId } = input
      mountBotTools(scopeCtx, {
        owner,
        store: host.store,
        seedMemory: async (sourceAgentId, botId) => await seedBotMemory(host, owner, sourceAgentId, botId, sessionId, agent.model ?? ''),
        createRoomSchedule: async (roomInput) => {
          if (host.createRoomSchedule === undefined) throw new BotInputError('the schedule service is not available')
          return await host.createRoomSchedule(owner, roomInput)
        },
      })
    },
  }
}
