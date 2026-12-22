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

export { DELEGATE_SEARCH_THRESHOLD } from './delegation/targets.ts'

/** One allowed delegate, as seen by the tool and the preset registry. */
export interface DelegateTarget {
  id: string
  name: string
  /** Exact qualified label the model passes to `delegate`. */
  label: string
  description: string
  model: string | null
  /** The outside agent it runs on, when it does. */
  runs_on?: string | null | undefined
  builtIn: boolean
}

export interface DelegateCatalogDeps {
  owner: OwnerId
  /** The session agent's id; excluded from its own target list. */
  selfId: string
  store: Store
  defaultModel: string
  delegation: AgentDelegation | undefined
  /** The agent's `multi_agent.enabled`: unset counts as on, an explicit `false` is Off. */
  multiAgentEnabled: boolean | undefined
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
  if (multiAgentEnabled === false || delegation?.mode === 'off') return []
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
    return { id: row.id, name, label, description: descriptionOf(row), model: row.model, runs_on: row.runs_on, builtIn: false }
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
