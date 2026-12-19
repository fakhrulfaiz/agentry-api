/**
 * Old delegation tool names to the kinds of target `delegate` offers. Saved agents and presets that still name an old
 * tool in `host_tools` keep what they allowed; DSH refuses a mask that names an unknown tool, so no old name (and no
 * `delegate`, which this API registers itself) may reach `tools.restrict`.
 */
import type { OAIHostToolsConfig } from '../types.ts'
import type { TargetKind } from './targets.ts'

const KIND_OF_OLD_TOOL: Readonly<Record<string, TargetKind>> = {
  subagent: 'helper',
  subagent_fork: 'fork',
  delegate_to_agent: 'agent',
  delegate_to_bot: 'bot',
  subagent_claude_code: 'coding',
}

/** Every tool name `delegate` replaced. They are always hidden from the model. */
export const OLD_DELEGATION_TOOLS: readonly string[] = [...Object.keys(KIND_OF_OLD_TOOL), 'find_agent', 'find_bot']

/** DSH tools that follow up on or stop a helper; `delegate` and `delegations` do both now. */
export const REPLACED_CONTROL_TOOLS: readonly string[] = ['send_message', 'interrupt_agent']

const ALL_KINDS: readonly TargetKind[] = ['helper', 'fork', 'agent', 'bot', 'coding']
const NEW_NAMES: readonly string[] = ['delegate', 'delegations']

/**
 * Which kinds of target an agent's old `host_tools` mask and its tool groups leave in.
 * @param mask - the agent's `host_tools`.
 * @param options - whether it is a built-in agent (whose `allow` narrows every kind), whether plain helpers and forks are
 *   left out (a built-in agent, the crowned bot), and the groups that are off.
 */
export function allowedKinds(mask: OAIHostToolsConfig | null | undefined, options: { builtIn: boolean; hiddenGroups: ReadonlySet<string>; withoutHelpers?: boolean }): ReadonlySet<TargetKind> {
  const kinds = new Set<TargetKind>(ALL_KINDS)
  // A built-in agent (no shell, no file writes) and the crowned Agentry bot only ask other agents, bots and coding tools:
  // a plain helper or fork does not inherit their mask, so it would have what they must not have.
  if (options.builtIn || options.withoutHelpers === true) { kinds.delete('helper'); kinds.delete('fork') }
  const deny = mask?.deny ?? []
  if (deny.includes('delegate')) return new Set()
  for (const name of deny) {
    const kind = KIND_OF_OLD_TOOL[name]
    if (kind !== undefined) kinds.delete(kind)
  }
  const allow = mask?.allow
  if (allow != null && !allow.includes('delegate')) {
    // A saved agent's `allow` only ever masked DSH's tools (the helpers); a built-in agent's masked ours too.
    const narrowed: readonly TargetKind[] = options.builtIn ? ALL_KINDS : ['helper', 'fork']
    for (const kind of narrowed) {
      const names = Object.entries(KIND_OF_OLD_TOOL).filter(([, k]) => k === kind).map(([name]) => name)
      if (!names.some(name => allow.includes(name))) kinds.delete(kind)
    }
  }
  if (options.hiddenGroups.has('helpers')) for (const kind of ['helper', 'fork', 'agent', 'coding'] as const) kinds.delete(kind)
  if (options.hiddenGroups.has('bots')) kinds.delete('bot')
  return kinds
}

/**
 * The mask without any delegation name, old or new, for DSH's `tools.restrict`.
 * @param mask - the agent's `host_tools`.
 */
export function withoutDelegationNames(mask: OAIHostToolsConfig | null | undefined): OAIHostToolsConfig | null | undefined {
  if (mask == null) return mask
  const drop = new Set([...OLD_DELEGATION_TOOLS, ...REPLACED_CONTROL_TOOLS, ...NEW_NAMES])
  return {
    ...mask,
    ...(mask.allow == null ? {} : { allow: mask.allow.filter(name => !drop.has(name)) }),
    ...(mask.deny == null ? {} : { deny: mask.deny.filter(name => !drop.has(name)) }),
  }
}
