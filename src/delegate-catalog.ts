/**
 * The model-facing catalog of saved agents one session may delegate to.
 * Targets are resolved from the session agent's `delegation` setting and the
 * owner's agent store; unsaved Library entries are not direct targets.
 */
import { descriptionOf } from './agent-description.ts'
import { getSavedAgent, listSavedAgents } from './agent-kind.ts'
import { AGENTRY_AGENT_ID, builtinAgent } from './builtin-agents.ts'
import type { OwnerId } from './auth/authenticator.ts'
import type { Store } from './store/store.ts'
import type { AgentDelegation, OAIAgent } from './types.ts'

/** At most this many targets are spelled out in the tool description. */
export const DELEGATE_SEARCH_THRESHOLD = 20

/** One allowed delegate, as seen by the tool and the preset registry. */
export interface DelegateTarget {
  id: string
  name: string
  /** Exact qualified label the model passes to `delegate_to_agent`. */
  label: string
  description: string
  model: string
  builtIn: boolean
}

/** The fields the model-facing text and search need; useful for table-driven tests. */
export type DelegateSummary = Pick<DelegateTarget, 'label' | 'description'>

export interface DelegateCatalogDeps {
  owner: OwnerId
  /** The session agent's id; excluded from its own target list. */
  selfId: string
  store: Store
  defaultModel: string
  delegation: AgentDelegation | undefined
  multiAgentEnabled: boolean
}

/** @returns the short id suffix that disambiguates two agents with one name. */
function shortId(id: string): string {
  return id.length > 8 ? id.slice(-8) : id
}

/**
 * Resolve the exact targets a session may name.
 * @param deps - session agent, owner and store.
 * @returns allowed targets in store/Choose order, with built-in Agentry last.
 */
export async function resolveDelegateTargets(deps: DelegateCatalogDeps): Promise<DelegateTarget[]> {
  const { owner, selfId, store, defaultModel, delegation, multiAgentEnabled } = deps
  if (!multiAgentEnabled || delegation?.mode === 'off') return []
  const chosen = delegation?.mode === 'choose' ? [...new Set(delegation.agent_ids)] : undefined
  const rows: OAIAgent[] = chosen === undefined
    ? (await listSavedAgents(store, owner, { limit: 100 })).data
    : (await Promise.all(chosen.map(id => getSavedAgent(store, owner, id)))).filter((a): a is OAIAgent => a !== undefined)

  const visible = rows.filter(row => row.id !== selfId)
  const names = new Map<string, number>()
  for (const row of visible) {
    const name = row.name?.trim() || row.id
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  const used = new Set<string>()
  const targets = visible.map((row): DelegateTarget => {
    const name = row.name?.trim() || row.id
    let label = names.get(name)! > 1 ? `${name} (Yours ${shortId(row.id)})` : `${name} (Yours)`
    if (used.has(label)) label = `${name} (Yours ${row.id})`
    used.add(label)
    return { id: row.id, name, label, description: descriptionOf(row), model: row.model, builtIn: false }
  })

  if (selfId !== AGENTRY_AGENT_ID) {
    const builtin = builtinAgent(AGENTRY_AGENT_ID, defaultModel)
    if (builtin !== undefined) {
      targets.push({
        id: builtin.id,
        name: builtin.name ?? 'Agentry',
        label: 'Agentry (Built in)',
        description: descriptionOf(builtin),
        model: builtin.model,
        builtIn: true,
      })
    }
  }
  return targets
}

/**
 * The `delegate_to_agent` description: a short catalog below the threshold,
 * otherwise the instruction to search first.
 * @param targets - allowed targets.
 */
export function delegateToolDescription(targets: readonly DelegateSummary[]): string {
  const header = 'Start a saved agent on a task. Use its exact qualified name, never a bare name. A delegated child can ask for approval; its request appears in this chat for the user to answer.'
  if (targets.length > DELEGATE_SEARCH_THRESHOLD) {
    return `${header} More than ${String(DELEGATE_SEARCH_THRESHOLD)} agents are available: call find_agent with a query to get qualified names and descriptions, then call this tool with one.`
  }
  return `${header}\nAvailable agents:\n${targets.map(t => `- ${t.label} — ${t.description}`).join('\n')}`
}

/**
 * @param targets - allowed targets.
 * @param query - the model's search words.
 * @returns up to ten targets whose label or description contains the words.
 */
export function findDelegateTargets(targets: readonly DelegateSummary[], query: string): DelegateSummary[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean)
  if (words.length === 0) return []
  return targets
    .filter(target => {
      const text = `${target.label} ${target.description}`.toLowerCase()
      return words.every(word => text.includes(word))
    })
    .slice(0, 10)
}

/**
 * @param targets - allowed targets.
 * @returns a refusal that lists the qualified labels the model may use.
 */
export function unknownDelegateError(targets: readonly DelegateSummary[]): string {
  const labels = targets.length > DELEGATE_SEARCH_THRESHOLD
    ? [...targets.slice(0, 10).map(t => t.label), '… (call find_agent for the rest)']
    : targets.map(t => t.label)
  return `Unknown agent. Use one of these qualified names: ${labels.join(', ')}.`
}
