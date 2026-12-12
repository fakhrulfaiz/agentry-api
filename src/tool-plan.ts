/**
 * Which tool groups a chat gets, and the order its tools are registered in.
 *
 * The plan is decided once, when the chat's agent is built (create or resume), from the agent's kind, its
 * preset, its own changes and the chat's: nothing here changes mid-chat or depends on the time, a counter or
 * a random value, so a chat's tool list stays byte-identical turn after turn (the cached prompt prefix holds).
 */
import type { OwnerId } from './auth/authenticator.ts'
import type { Store } from './store/store.ts'
import { isBotAgent } from './agent-kind.ts'
import { BLOCK_RANK, TOOL_GROUPS, groupOfTool, resolveToolModes, type ResolvedToolModes, type ToolKind } from './tool-groups.ts'
import { presetFor, presetModesFor, type ToolsConfig } from './tool-presets.ts'
import type { AgentryPreset, OAIAgent } from './types.ts'

/** The kind of agent a chat runs: server defaults are set per kind. */
export function toolKindOf(agent: Pick<OAIAgent, 'built_in' | 'metadata'>): ToolKind {
  if (agent.built_in === true) return 'builtin'
  return isBotAgent(agent) ? 'bot' : 'agent'
}

/** The settled plan of one chat. */
export interface ToolPlan extends ResolvedToolModes {
  kind: ToolKind
  preset: AgentryPreset
}

/**
 * Settle the group modes for an agent: server default for its kind, then its preset, then its own `tool_groups`.
 * (A chat's own overrides are already merged into the session's agent when the chat is created.)
 * Built-in agents follow no preset: their own `host_tools.allow` list is their tool set.
 */
export async function planTools(store: Store, owner: OwnerId, config: ToolsConfig, agent: Pick<OAIAgent, 'built_in' | 'metadata' | 'preset' | 'tool_groups'>): Promise<ToolPlan> {
  const kind = toolKindOf(agent)
  const preset = await presetFor(store, owner, config, kind === 'builtin' ? null : agent.preset)
  const resolved = resolveToolModes({
    server: config.defaults[kind],
    ...(kind === 'builtin' ? {} : { preset: presetModesFor(preset, kind) }),
    agent: agent.tool_groups,
  })
  return { kind, preset, ...resolved }
}

/** Tools no group governs sort after the groups of the middle block, by name. */
const UNGROUPED_INDEX = TOOL_GROUPS.length

/**
 * Sort key of a tool in the registered list: shared tools first (Core), then groups that differ by kind,
 * then per-agent tools (apps), each in group order and by name inside a group. Two agents with the same groups
 * therefore share the longest possible leading block of the list.
 * @param name - tool name.
 * @param extra - run-time tool names with their group (saved app tools).
 */
export function toolOrderKey(name: string, extra?: ReadonlyMap<string, string>): [number, number, string] {
  const id = groupOfTool(name, extra)
  const index = TOOL_GROUPS.findIndex(group => group.id === id)
  const group = index === -1 ? undefined : TOOL_GROUPS[index]
  return [group === undefined ? BLOCK_RANK.kind : BLOCK_RANK[group.block], index === -1 ? UNGROUPED_INDEX : index, name]
}

/** Compare two {@link toolOrderKey}s. Plain code-unit comparison: no locale, so the order is the same everywhere. */
export function compareToolKeys(a: [number, number, string], b: [number, number, string]): number {
  return a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0)
}

/**
 * Put a chat's own tool settings over its agent's. A chat that names a preset starts from that preset and uses the chat's
 * `tool_groups` only (the agent's own preset and group changes are not used for it); otherwise the chat's groups are
 * merged over the agent's, group by group.
 * @param agent - the session's agent.
 * @param chat - `preset` and `tool_groups` of the session-create body.
 * @returns the agent the chat runs (stored in the session's config, so a resume builds the same list).
 */
export function withChatTools<T extends Pick<OAIAgent, 'preset' | 'tool_groups'>>(agent: T, chat: { preset?: string | null | undefined; tool_groups?: OAIAgent['tool_groups'] | undefined }): T {
  const { tool_groups: own, preset: ownPreset, ...rest } = agent as T & Record<string, unknown>
  if (chat.preset != null) {
    const groups = chat.tool_groups ?? {}
    return { ...rest, preset: chat.preset, ...(Object.keys(groups).length > 0 ? { tool_groups: groups } : {}) } as unknown as T
  }
  const merged = { ...(own as OAIAgent['tool_groups']), ...(chat.tool_groups ?? {}) }
  return { ...rest, ...(ownPreset == null ? {} : { preset: ownPreset }), ...(Object.keys(merged).length > 0 ? { tool_groups: merged } : {}) } as unknown as T
}
