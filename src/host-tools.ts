/**
 * Validate and apply DSH `host_tools` masks onto a scoped Host tool registry.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { OAIHostToolsConfig } from './types.ts'

/**
 * Reject empty or non-array `host_tools` filters before session create.
 * @param hostTools - wire `host_tools` field, or omitted.
 * @returns an error message, or `undefined` when valid / absent.
 */
export function validateHostTools(hostTools: OAIHostToolsConfig | null | undefined): string | undefined {
  if (hostTools === undefined || hostTools === null) return undefined
  const allow = hostTools.allow
  const deny = hostTools.deny
  if (allow == null && deny == null) {
    return 'host_tools requires allow and/or deny'
  }
  if (allow != null && !isStringArray(allow)) {
    return 'host_tools.allow must be an array of tool name strings'
  }
  if (deny != null && !isStringArray(deny)) {
    return 'host_tools.deny must be an array of tool name strings'
  }
  return undefined
}

/**
 * Host tools no Agentry session may use. `plugin_manager` installs plugins
 * host-wide into the server process for every user; operators install plugins
 * from the DSH GUI or `dsh plugin add` instead.
 */
export const ALWAYS_DENIED_HOST_TOOLS: readonly string[] = ['plugin_manager']

/**
 * Apply a validated Host tool mask on the agent scope. DSH's `tools.restrict` masks only the
 * preset's (global) tools and refuses any other name, so the names of tools this session
 * registered on its own scope (`scopeNames`, see `withToolFilter`) are left out of the mask.
 * @param agentCtx - agent-scoped Cordis context from `agents.create` setup.
 * @param hostTools - validated mask; no-op when absent.
 * @param scopeNames - tools registered (or skipped) on the agent scope.
 */
export function applyHostToolsRestrict(
  agentCtx: Context,
  hostTools: OAIHostToolsConfig | null | undefined,
  scopeNames: ReadonlySet<string> = new Set(),
  /** Drop names this setup does not have instead of failing (built-in agents and delegated helpers, whose lists are ours). */
  lenient = false,
  /** Names a tool group that is off hides: dropped, never an error, when this setup has no such tool (a group lists tools of optional plugins). */
  groupDeny: readonly string[] = [],
  /** Inherited (preset) tools to hide even when this scope registers a tool of the same name: that own tool stays, only the inherited one goes. Dropped, never an error, when no preset offers it. */
  hideInherited: readonly string[] = [],
): void {
  let allow = hostTools?.allow?.filter(name => !scopeNames.has(name))
  let deny = [...new Set([...(hostTools?.deny ?? []), ...ALWAYS_DENIED_HOST_TOOLS, ...groupDeny].filter(name => !scopeNames.has(name)).concat(hideInherited))]
  const soft = new Set([...groupDeny, ...hideInherited])
  try {
    agentCtx.tools.restrict({ ...(allow != null ? { allow } : {}), deny })
  } catch (error: unknown) {
    // A setup without some of the listed tools (a delegated helper's preset has fewer) must still start: DSH refuses
    // the whole mask when it names a tool it does not know, so drop exactly the names it reports and apply the rest.
    // Group names are always dropped; the names a caller listed only when `lenient`.
    const unknown = unknownRestrictNames(error)
    if (unknown === undefined) throw error
    const droppable = new Set([...unknown].filter(name => lenient || soft.has(name)))
    if (droppable.size < unknown.size) throw error
    allow = allow?.filter(name => !droppable.has(name))
    deny = deny.filter(name => !droppable.has(name))
    agentCtx.tools.restrict({ ...(allow != null ? { allow } : {}), deny })
  }
}

/** The tool names DSH's `tools.restrict()` refused as unknown, or `undefined` for any other error. */
export function unknownRestrictNames(error: unknown): ReadonlySet<string> | undefined {
  const message = error instanceof Error ? error.message : ''
  const match = /names unknown (?:inherited|global) tools? (.*?); known (?:inherited|global) tools:/su.exec(message)
  if (match === null) return undefined
  return new Set([...match[1]!.matchAll(/"([^"]+)"/gu)].map(m => m[1]!))
}

/** A tool registration held back by {@link withToolFilter} until it can be registered in order. */
export type RegistrationSink = Array<{ definition: { name: string }; rest: unknown[] }>

/**
 * Register held-back tools on the real scope in a fixed order.
 * @param agentCtx - the real agent scope.
 * @param sink - what `withToolFilter` collected; emptied.
 * @param compare - total order over tool names.
 */
export function flushRegistrations(agentCtx: Context, sink: RegistrationSink, compare: (a: string, b: string) => number): void {
  const held = sink.splice(0).sort((a, b) => compare(a.definition.name, b.definition.name))
  for (const { definition, rest } of held) (agentCtx.tools.register as (...args: unknown[]) => unknown).call(agentCtx.tools, definition, ...rest)
}

/**
 * The agent scope with a filtered `tools.register`: a tool `keep` refuses is not registered.
 * This is how a `host_tools` mask reaches tools the session registers on its own scope
 * (agent, Agentry, sandbox and skill tools), which `tools.restrict` cannot mask. Every
 * name passed to `register` is added to `seen`, for `applyHostToolsRestrict`.
 * @param agentCtx - agent-scoped Cordis context.
 * @param keep - whether a scope tool stays.
 * @param seen - collects the scope tool names.
 * @param change - a last change to a tool that stays.
 */
export function withToolFilter(agentCtx: Context, keep: (name: string) => boolean, seen: Set<string>, sink?: RegistrationSink, change: (definition: { name: string }) => { name: string } = definition => definition): Context {
  const tools = agentCtx.tools
  const filtered = new Proxy(tools, {
    get(target, prop) {
      if (prop === 'register') {
        return (definition: { name: string }, ...rest: unknown[]) => {
          seen.add(definition.name)
          if (!keep(definition.name)) return () => {}
          // With a sink the registration waits so the tools are registered in one fixed order (`flushRegistrations`).
          if (sink !== undefined) { sink.push({ definition, rest }); return () => {} }
          return (target.register as (...args: unknown[]) => unknown).call(target, change(definition), ...rest)
        }
      }
      const value: unknown = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
  return new Proxy(agentCtx, {
    get(target, prop) {
      if (prop === 'tools') return filtered
      const value: unknown = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}
