/**
 * What can drive a chat, as one list (`GET /agents/harnesses`): Agentry's own loop (`api`), every coding tool and every outside agent, with
 * where each can run and which models it offers. The web app reads only this. Nothing here changes how a chat runs.
 */
import type { OutsideAgent } from '../self-contained.ts'
import type { CodingTool } from './routes.ts'

/** The loop that answers a chat: Agentry's own, or a coding tool (`coding:claude-code`, `coding:codex`, `coding:gemini`, `coding:custom:<id>`), or an outside agent (its `runs_on` value). */
export type Harness = 'api' | `coding:${string}` | (string & {})

/** A harness with the model and thinking level it runs. `model` null is the harness's own default. */
export interface Brain {
  harness: Harness
  model: string | null
  effort?: string
}

/** One model a harness offers. */
export interface HarnessModel {
  id: string
  label: string
  /** The model cannot be used now; `reason` says why. */
  blocked?: boolean
  reason?: string
}

/** How far a harness's model list can be trusted. */
export type ModelsState = 'confirmed' | 'signedOut' | 'timedOut' | 'failed'

export interface HarnessEntry {
  id: Harness
  name: string
  kind: 'api' | 'coding' | 'agent'
  /** A whole agent that runs outside Agentry: chosen with `runs_on`, and Agentry's instructions, tools, apps, skills, memory and reasoning effort do not reach it. */
  self_contained?: true
  description?: string
  /** What an outside agent is written with (`langgraph`, `crewai`), when known. */
  framework?: string
  available: boolean
  /** Why it is not available, in words for a person. */
  reason?: string
  where: Array<'desktop' | 'sandbox'>
  models?: HarnessModel[]
  models_state?: ModelsState
  /** The model used when none is chosen, in words, when it is known. */
  default_model?: string
  efforts?: string[]
  install?: { command: string }
  source?: 'preset' | 'custom'
}

/** A custom ACP agent as the harness list needs it. */
export interface CustomHarness {
  id: string
  name: string
  models: HarnessModel[] | undefined
  models_state: ModelsState | undefined
  default_model?: string | undefined
  /** Whether the program was found on the computer, `undefined` when not looked up. */
  found: boolean | undefined
}

/** The models found for a coding tool. */
export interface FoundModels {
  models: HarnessModel[]
  models_state: ModelsState
  default_model?: string
}

/** The harness id of a coding tool in the tools list. */
export const codingHarness = (toolId: string): Harness => `coding:${toolId}`

/**
 * @param api - the models Agentry's own loop can use (empty when providers cannot be read).
 * @param tools - the coding tools the deployment offers, as `GET /agents/coding-tools` lists them.
 * @param custom - the owner's own ACP agents.
 * @param discovered - the models found for the coding tools (by tool id), when known.
 * @param outside - the agents that run outside Agentry.
 * @returns the entries: `api` first, then each tool in the tools' order, the custom agents, and the outside agents.
 */
export function buildHarnesses(api: ReadonlyArray<{ id: string; label: string; available: boolean; reason?: string }>, tools: readonly CodingTool[], custom: readonly CustomHarness[], discovered: ReadonlyMap<string, FoundModels> = new Map(), outside: readonly OutsideAgent[] = []): HarnessEntry[] {
  const out: HarnessEntry[] = []
  const usable = api.some(model => model.available)
  out.push({
    id: 'api',
    name: 'Agentry',
    kind: 'api',
    available: usable || api.length === 0,
    ...(usable || api.length === 0 ? {} : { reason: api.find(model => model.reason !== undefined)?.reason ?? 'No model can be used' }),
    where: ['desktop', 'sandbox'],
    models: api.map(model => ({ id: model.id, label: model.label, ...(model.available ? {} : { blocked: true, reason: model.reason ?? 'Not available' }) })),
    source: 'preset',
  })
  for (const tool of tools) {
    const acp = tool.protocol === 'acp'
    const available = tool.signed_in || tool.signed_in_here === true
    const found = discovered.get(tool.id)
    // The owner's own default for the tool comes before the tool's (`CodingHost.defaultModel`).
    const used = tool.model === null ? found?.default_model : found?.models.find(model => model.id === tool.model)?.label ?? tool.model
    out.push({
      id: codingHarness(tool.id),
      name: tool.name,
      kind: 'coding',
      available,
      ...(available ? {} : { reason: acp || (tool.signed_in_here !== undefined && tool.installed !== true) ? `${tool.name} is not installed on this computer` : tool.sign_in === 'key' ? `${tool.name} has no key` : `${tool.name} is not signed in` }),
      where: acp ? ['desktop'] : ['desktop', 'sandbox'],
      ...(acp && tool.install_command !== undefined ? { install: { command: tool.install_command } } : {}),
      ...(found === undefined ? {} : { models: found.models, models_state: found.models_state }),
      ...(used === undefined ? {} : { default_model: used }),
      source: 'preset',
    })
  }
  for (const agent of custom) {
    const available = agent.found !== false
    out.push({
      id: codingHarness(`custom:${agent.id}`),
      name: agent.name,
      kind: 'coding',
      available,
      ...(available ? {} : { reason: `${agent.name} was not found on this computer` }),
      where: ['desktop'],
      ...(agent.models === undefined ? {} : { models: agent.models }),
      ...(agent.models_state === undefined ? {} : { models_state: agent.models_state }),
      ...(agent.default_model === undefined ? {} : { default_model: agent.default_model }),
      source: 'custom',
    })
  }
  for (const agent of outside) {
    out.push({
      id: agent.id,
      name: agent.name,
      kind: 'agent',
      self_contained: true,
      ...(agent.description === '' ? {} : { description: agent.description }),
      ...(agent.framework === undefined ? {} : { framework: agent.framework }),
      available: agent.available,
      ...(agent.reason === undefined ? {} : { reason: agent.reason }),
      where: ['desktop', 'sandbox'],
      models: agent.models.map(id => ({ id, label: id })),
      models_state: 'confirmed',
      ...(agent.model === undefined ? {} : { default_model: agent.model }),
    })
  }
  return out
}
