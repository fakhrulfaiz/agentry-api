/**
 * Model-facing delegation tools. `delegate_to_agent` starts one saved agent on
 * a self-contained task as a DSH subagent; above the catalog threshold,
 * `find_agent` lets the model search qualified names first. This module owns
 * the tool surface only — the preset registry and child setup live elsewhere.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { DELEGATE_SEARCH_THRESHOLD, delegateToolDescription, findDelegateTargets, unknownDelegateError, type DelegateTarget } from './delegate-catalog.ts'

export { DELEGATE_SEARCH_THRESHOLD }
export type { DelegateTarget }

export const DELEGATE_TOOL_NAMES = ['delegate_to_agent', 'find_agent'] as const

/**
 * Mirror of DSH's `delegationDepthOf`: the persisted session header is
 * authoritative and runtime options may only deepen it. Kept structural so
 * the API takes no runtime dependency on the subagent service bundle; an
 * absent or malformed depth reads as top level.
 * @param agent - the live agent handed to a tool call.
 * @returns the agent's non-negative delegation depth.
 */
export function liveDelegationDepth(agent: unknown): number {
  if (agent === null || typeof agent !== 'object') return 0
  const live = agent as {
    options?: { subagentDepth?: unknown }
    session?: { header?: { delegationDepth?: unknown } }
  }
  const depth = (value: unknown): number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0) ? value : 0
  return Math.max(depth(live.session?.header?.delegationDepth), depth(live.options?.subagentDepth))
}

/** The DSH tool-execution fields this module needs. */
export interface DelegateExec {
  agent?: unknown
  signal: AbortSignal
}

export interface DelegateToolsDeps {
  /** Resolved at session setup; an empty list means no delegation tools at all. */
  targets: readonly DelegateTarget[]
  /** Acquires a child preset and starts the activation. */
  start: (target: DelegateTarget, task: string, exec: DelegateExec) => Promise<DelegateStart>
  /** Current delegation depth; depth 1 is the shipped limit, so children cannot delegate. */
  depthOf?: (agent: unknown) => number
}

/** The accepted activation, with its result so the caller can hold the preset lease. */
export interface DelegateStart {
  childId: string
  result?: Promise<unknown>
}

type Args = Record<string, unknown>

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

/**
 * Register the delegation tools on a session's agent scope.
 * @param agentCtx - agent-scoped Cordis context.
 * @param deps - resolved targets, activation callback and depth check.
 */
export function mountDelegateTools(agentCtx: Context, deps: DelegateToolsDeps): void {
  const { targets, start } = deps
  if (targets.length === 0) return
  const byLabel = new Map(targets.map(target => [target.label, target]))
  // Models often pass the plain name or id; accept either when exactly one target matches.
  const resolveTarget = (raw: string): DelegateTarget | undefined => {
    const wanted = raw.trim()
    const exact = byLabel.get(wanted)
    if (exact !== undefined) return exact
    const lower = wanted.toLowerCase()
    const matches = targets.filter(target => target.id === wanted || target.name.toLowerCase() === lower)
    return matches.length === 1 ? matches[0] : undefined
  }
  const tools: ToolDefinition[] = [
    tool(
      'delegate_to_agent',
      delegateToolDescription(targets),
      object({
        agent: { type: 'string', minLength: 1, description: 'The exact qualified agent name from this tool description or find_agent.' },
        task: { type: 'string', minLength: 1, description: 'A complete, self-contained task for the saved agent.' },
      }, ['agent', 'task']),
      async (args, exec) => {
        const target = resolveTarget(typeof args.agent === 'string' ? args.agent : '')
        if (target === undefined) return { error: unknownDelegateError(targets) }
        const task = typeof args.task === 'string' ? args.task.trim() : ''
        if (task === '') return { error: 'task must not be empty' }
        if ((deps.depthOf?.(exec.agent) ?? 0) >= 1) {
          return { error: 'Delegation depth reached: do this work directly. A delegated agent cannot delegate again.' }
        }
        const result = await start(target, task, exec)
        return { started: true, subagent_id: result.childId }
      },
    ),
  ]
  if (targets.length > DELEGATE_SEARCH_THRESHOLD) {
    tools.push(tool(
      'find_agent',
      'Find a saved agent by name or what it does; returns exact qualified names for delegate_to_agent.',
      object({ query: { type: 'string', minLength: 1 } }, ['query']),
      async (args) => ({
        agents: findDelegateTargets(targets, typeof args.query === 'string' ? args.query : '').map(target => ({ label: target.label, description: target.description })),
      }),
    ))
  }
  for (const definition of tools) agentCtx.tools.register(definition)
}

/** `ctx.subagents` as used here; the rest of the service is intentionally opaque. */
interface SubagentsActivation {
  startActivation(spec: {
    provider: string
    label: string
    request: {
      parent: unknown
      prompt: Array<{ type: 'text'; text: string }>
      agentPreset: string
      agentOptions: { model: string }
      maxDepth: number
    }
    signal: AbortSignal
    delivery: 'parent' | 'caller'
  }): Promise<{ childId: string; result?: Promise<unknown> }>
}

/**
 * Start one child under an already acquired preset.
 * @param agentCtx - agent-scoped context with `subagents`.
 * @param target - resolved saved agent.
 * @param task - self-contained prompt.
 * @param exec - tool execution with the live parent and cancellation signal.
 * @param presetId - the target's composition, including the inherited sandbox.
 */
export async function delegateActivation(agentCtx: Context, target: DelegateTarget, task: string, exec: DelegateExec, presetId: string, options: { delivery?: 'parent' | 'caller' } = {}): Promise<DelegateStart> {
  const parent = exec.agent
  if (parent === undefined) throw new Error('delegation needs a live parent agent')
  // A Cordis context throws on a plain property read of a service it does not inject; look it up with get().
  const lookup = (agentCtx as { get?: (name: string) => unknown }).get
  let subagents = (typeof lookup === 'function' ? lookup.call(agentCtx, 'subagents') : undefined) as SubagentsActivation | undefined
  if (subagents === undefined) {
    try { subagents = (agentCtx as { subagents?: SubagentsActivation }).subagents } catch { subagents = undefined }
  }
  if (subagents === undefined) throw new Error('this deployment cannot start subagents')
  const activation = await subagents.startActivation({
    provider: 'spawn',
    label: target.name,
    request: {
      parent,
      prompt: [{ type: 'text', text: task }],
      agentPreset: presetId,
      agentOptions: { model: target.model },
      maxDepth: 1,
    },
    signal: exec.signal,
    delivery: options.delivery ?? 'parent',
  })
  return { childId: activation.childId, ...(activation.result === undefined ? {} : { result: activation.result }) }
}
