/**
 * Bots as delegation targets. A bot target starts another of the owner's bots on a self-contained task as a DSH
 * subagent with caller delivery, waits for it, and returns its answer to the lead bot, which tells the user.
 * The lead stays the only speaker in the chat; the other bot never appears as a second author.
 */
import type { BotContact } from './bot-contacts.ts'
import { DelegationLedger } from './delegation/ledger.ts'
import type { Target } from './delegation/targets.ts'
import { textFromContent } from './input.ts'
import type { DelegateExec, DelegateStart } from './mount-delegate-tools.ts'

export interface BotRelayDeps {
  contacts: readonly BotContact[]
  ledger: DelegationLedger
  start: (target: BotContact, task: string, exec: DelegateExec) => Promise<DelegateStart>
}

function contactDescription(contact: BotContact): string {
  const place = contact.crowned ? 'Crowned' : contact.department ?? 'Bots'
  return `${contact.name} (${place})${contact.description === '' ? '' : `: ${contact.description}`}`
}

/** @returns one target per bot the caller may ask; it waits for the bot's answer. */
export function botTargets(deps: BotRelayDeps): Target[] {
  return deps.contacts.map((contact): Target => ({
    kind: 'bot',
    id: contact.id,
    label: `@${contact.handle}`,
    aliases: [contact.handle, contact.id, contact.name],
    description: contactDescription(contact),
    acceptsModel: false,
    async start({ task, exec }) {
      const started = await deps.start(contact, task, exec)
      deps.ledger.add({ id: started.childId, label: `@${contact.handle}`, kind: 'bot' }, started.result)
      const result = await started.result as { output?: unknown; stopReason?: string; stop_reason?: string } | undefined
      const stop = result?.stopReason ?? result?.stop_reason
      return { id: started.childId, answer: textFromContent(result?.output), ...(stop === undefined ? {} : { stopReason: stop }) }
    },
  }))
}
