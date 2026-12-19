/**
 * Starting delegated children. The model-facing `delegate` tool lives in `src/delegation/tool.ts`; this module holds
 * what starts a DSH child under an acquired preset, plus the live-depth helper.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { DelegateTarget } from './delegate-catalog.ts'

export type { DelegateTarget }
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

/** The accepted activation, with its result so the caller can hold the preset lease. */
export interface DelegateStart {
  childId: string
  result?: Promise<unknown>
}

/** `ctx.subagents` as used here; the rest of the service is intentionally opaque. */
export interface SubagentsService {
  startActivation(spec: {
    provider: string
    label: string
    request: {
      parent: unknown
      prompt: Array<{ type: 'text'; text: string }>
      agentPreset?: string
      agentOptions?: { model: string }
      maxDepth?: number
    }
    signal: AbortSignal
    delivery: 'parent' | 'caller'
  }): Promise<{ childId: string; result?: Promise<unknown> }>
  sendMessage(sender: unknown, targetId: string, content: Array<{ type: 'text'; text: string }>, options: { signal: AbortSignal }): Promise<unknown>
  interrupt(targetId: string, authority: { kind: 'ancestor'; agent: unknown }): void
  /** Resolves once the parent's child work has been joined, after each child's answer was delivered to the parent. */
  waitForChildren(parent: unknown): Promise<boolean>
  /** Stop every managed descendant of these live parents (the only way, besides `interrupt`, to end an accepted external run). */
  drainDescendants(parents: readonly unknown[]): Promise<void>
}

/** The session's `subagents` service. A Cordis context throws on a plain property read of a service it does not inject; look it up with get(). */
export function subagentsOf(agentCtx: Context): SubagentsService {
  const lookup = (agentCtx as { get?: (name: string) => unknown }).get
  let subagents = (typeof lookup === 'function' ? lookup.call(agentCtx, 'subagents') : undefined) as SubagentsService | undefined
  if (subagents === undefined) {
    try { subagents = (agentCtx as unknown as { subagents?: SubagentsService }).subagents } catch { subagents = undefined }
  }
  if (subagents === undefined) throw new Error('this deployment cannot start subagents')
  return subagents
}

/** What one child needs besides the task. */
export interface ChildSpec {
  provider: string
  label: string
  /** The child's composition, including the inherited sandbox; omitted joins the parent's. */
  presetId?: string
  model?: string
  delivery: 'parent' | 'caller'
}

/**
 * Start one child of the live parent in `exec`, one level deep.
 * @param agentCtx - agent-scoped context with `subagents`.
 * @param spec - provider, label, optional preset and model, and who gets the result.
 * @param task - self-contained prompt.
 * @param exec - tool execution with the live parent and cancellation signal.
 */
export async function startChild(agentCtx: Context, spec: ChildSpec, task: string, exec: DelegateExec): Promise<DelegateStart> {
  const parent = exec.agent
  if (parent === undefined) throw new Error('delegation needs a live parent agent')
  const activation = await subagentsOf(agentCtx).startActivation({
    provider: spec.provider,
    label: spec.label,
    request: {
      parent,
      prompt: [{ type: 'text', text: task }],
      ...(spec.presetId === undefined ? {} : { agentPreset: spec.presetId }),
      ...(spec.model === undefined ? {} : { agentOptions: { model: spec.model } }),
      maxDepth: 1,
    },
    signal: exec.signal,
    delivery: spec.delivery,
  })
  return { childId: activation.childId, ...(activation.result === undefined ? {} : { result: activation.result }) }
}

/**
 * Start one saved agent under an already acquired preset.
 * @param agentCtx - agent-scoped context with `subagents`.
 * @param target - resolved saved agent.
 * @param task - self-contained prompt.
 * @param exec - tool execution with the live parent and cancellation signal.
 * @param presetId - the target's composition, including the inherited sandbox.
 */
export async function delegateActivation(agentCtx: Context, target: DelegateTarget, task: string, exec: DelegateExec, presetId: string, options: { delivery?: 'parent' | 'caller' } = {}): Promise<DelegateStart> {
  return await startChild(agentCtx, { provider: 'spawn', label: target.name, presetId, model: target.model, delivery: options.delivery ?? 'parent' }, task, exec)
}
