/**
 * Bot-to-bot relay. `delegate_to_bot` starts another of the owner's bots on a self-contained task as a DSH
 * subagent with caller delivery, waits for it, and returns its answer to the lead bot, which tells the user.
 * The lead stays the only speaker in the chat; the other bot never appears as a second author.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BotContact } from './bot-contacts.ts'
import { DELEGATE_SEARCH_THRESHOLD } from './delegate-catalog.ts'
import { textFromContent } from './input.ts'
import type { DelegateExec, DelegateStart } from './mount-delegate-tools.ts'

export const BOT_RELAY_TOOL_NAMES = ['delegate_to_bot', 'find_bot'] as const

export interface BotRelayDeps {
  contacts: readonly BotContact[]
  /** Current delegation depth; a delegated bot cannot relay again. */
  depthOf?: (agent: unknown) => number
  start: (target: BotContact, task: string, exec: DelegateExec) => Promise<DelegateStart>
}

type Args = Record<string, unknown>

/** @returns the contact a model-supplied reference names: @handle, handle, exact label, unique name or id. */
export function resolveContact(contacts: readonly BotContact[], raw: string): BotContact | undefined {
  const wanted = raw.trim().replace(/^@+/u, '').toLowerCase()
  if (wanted === '') return undefined
  const byHandle = contacts.find(contact => contact.handle.toLowerCase() === wanted || contact.id.toLowerCase() === wanted)
  if (byHandle !== undefined) return byHandle
  const label = contacts.find(contact => contactLabel(contact).toLowerCase() === wanted)
  if (label !== undefined) return label
  const named = contacts.filter(contact => contact.name.toLowerCase() === wanted)
  return named.length === 1 ? named[0] : undefined
}

function contactLabel(contact: BotContact): string {
  return `@${contact.handle} — ${contact.name} (${contact.crowned ? 'Crowned' : contact.department ?? 'Bots'})`
}

function unknownBot(contacts: readonly BotContact[]): string {
  return `Unknown or ambiguous bot. Bots you can ask: ${contacts.map(contactLabel).join('; ') || 'none'}`
}

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false,
})

function tool(name: string, description: string, parameters: Record<string, unknown>, run: (args: Args, exec: DelegateExec) => Promise<unknown>): ToolDefinition {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args: unknown, exec?: unknown) {
      return JSON.stringify(await run((args ?? {}) as Args, exec as DelegateExec))
    },
  } as ToolDefinition
}

/** Register `delegate_to_bot` (and `find_bot` for big rosters) on a bot session's scope. */
export function mountBotRelay(agentCtx: Context, deps: BotRelayDeps): void {
  const { contacts } = deps
  if (contacts.length === 0) return
  const tools: ToolDefinition[] = [
    tool(
      'delegate_to_bot',
      `Ask another bot to do a task and wait for its answer. Bots you can ask: ${contacts.length > DELEGATE_SEARCH_THRESHOLD ? 'many; use find_bot first' : contacts.map(contactLabel).join('; ')}. Then tell the user what it found; never answer as that bot.`,
      object({
        bot: { type: 'string', minLength: 1, description: 'The bot handle (for example "wren" or "@wren").' },
        task: { type: 'string', minLength: 1, description: 'A complete, self-contained request for the bot.' },
      }, ['bot', 'task']),
      async (args, exec) => {
        const target = resolveContact(contacts, typeof args.bot === 'string' ? args.bot : '')
        if (target === undefined) return { error: unknownBot(contacts) }
        const task = typeof args.task === 'string' ? args.task.trim() : ''
        if (task === '') return { error: 'task must not be empty' }
        if ((deps.depthOf?.(exec.agent) ?? 0) >= 1) {
          return { error: 'Delegation depth reached: do this work directly. A delegated bot cannot ask another bot.' }
        }
        const started = await deps.start(target, task, exec)
        const result = await started.result as { output?: unknown; stopReason?: string; stop_reason?: string } | undefined
        const answer = textFromContent(result?.output)
        const stop = result?.stopReason ?? result?.stop_reason
        return {
          bot: target.handle,
          name: target.name,
          answer,
          ...(stop !== undefined && stop !== 'completed' ? { stop_reason: stop } : {}),
        }
      },
    ),
  ]
  if (contacts.length > DELEGATE_SEARCH_THRESHOLD) {
    tools.push(tool(
      'find_bot',
      'Find a bot by name or what it does; returns handles for delegate_to_bot.',
      object({ query: { type: 'string', minLength: 1 } }, ['query']),
      async (args) => {
        const q = (typeof args.query === 'string' ? args.query : '').toLowerCase()
        return { bots: contacts.filter(contact => `${contact.name} ${contact.handle} ${contact.description}`.toLowerCase().includes(q)).slice(0, 20).map(contactLabel) }
      },
    ))
  }
  for (const definition of tools) agentCtx.tools.register(definition)
}
