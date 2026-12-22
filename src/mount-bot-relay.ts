/**
 * Bots as delegation targets. A bot target starts another of the owner's bots on a self-contained task as a DSH
 * subagent. In a bot's chat the asking bot goes on: the answer comes back to it by itself as a new turn (parent
 * delivery) and it tells the user then. A bot asked by a bot, and the chats of schedules and kanban cards, wait for the
 * answer inside the call (caller delivery). The lead stays the only speaker in the chat; the other bot never appears
 * as a second author.
 */
import type { BotContact } from './bot-contacts.ts'
import { DelegationLedger } from './delegation/ledger.ts'
import { DelegationRefusal, type Target } from './delegation/targets.ts'
import { textFromContent } from './input.ts'
import { liveDelegationDepth, type DelegateExec, type DelegateStart } from './mount-delegate-tools.ts'

export interface BotRelayDeps {
  contacts: readonly BotContact[]
  ledger: DelegationLedger
  /** `delivery`: `parent` returns at once and the answer arrives later as a turn; `caller` waits for it. */
  start: (target: BotContact, task: string, exec: DelegateExec, delivery: 'parent' | 'caller') => Promise<DelegateStart>
  /** Whether the asking chat goes on while the other bot works: a bot's own chat. False for schedules and kanban cards. */
  background: boolean
  /** The bot's name when the owner has paused it, asked at each start (a pause can come after the chat began). */
  pausedName: (botId: string) => Promise<string | undefined>
}

function contactDescription(contact: BotContact): string {
  const place = contact.crowned ? 'Crowned' : contact.department ?? 'Bots'
  return `${contact.name} (${place})${contact.description === '' ? '' : `: ${contact.description}`}`
}

/** @returns one target per bot the caller may ask; it waits for the answer only when it cannot be woken by it. */
export function botTargets(deps: BotRelayDeps): Target[] {
  return deps.contacts.map((contact): Target => ({
    kind: 'bot',
    id: contact.id,
    label: `@${contact.handle}`,
    aliases: [contact.handle, contact.id, contact.name],
    description: contactDescription(contact),
    acceptsModel: false,
    async start({ task, exec }) {
      const paused = await deps.pausedName(contact.id)
      if (paused !== undefined) throw new DelegationRefusal(`${paused} is paused`)
      // A bot asked by a bot (depth 1 or more) has nobody to wake it, so it waits for its own work.
      const wait = !deps.background || liveDelegationDepth(exec.agent) >= 1
      const started = await deps.start(contact, task, exec, wait ? 'caller' : 'parent')
      deps.ledger.add({ id: started.childId, label: `@${contact.handle}`, kind: 'bot' }, started.result)
      if (!wait) return { id: started.childId }
      const result = await started.result as { output?: unknown; stopReason?: string; stop_reason?: string } | undefined
      const stop = result?.stopReason ?? result?.stop_reason
      return { id: started.childId, answer: textFromContent(result?.output), ...(stop === undefined ? {} : { stopReason: stop }) }
    },
  }))
}
