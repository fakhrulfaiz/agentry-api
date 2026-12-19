/**
 * The model-facing `delegate` and `delegations` tools. `delegate` resolves a name against the chat's targets (or
 * continues an earlier delegation by id) and starts the work; `delegations` lists, searches and stops. The targets
 * come from sources registered by the session setup, so this module knows nothing about where they come from.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { DelegateExec } from '../mount-delegate-tools.ts'
import { DelegationRefusal, describeTargets, findTargets, resolveTarget, type StartedDelegation, type StartRequest, type Target, type UnavailableTarget } from './targets.ts'

export const DELEGATION_TOOL_NAMES = ['delegate', 'delegations'] as const

export interface DelegationRow { id: string; label: string; state: 'running' | 'done' | 'failed' | 'stopped'; /** Why it failed, when known. */ reason?: string }

export interface DelegationToolDeps {
  targets: readonly Target[]
  /** The coding tool the user wants coding work to go to. */
  preferredCoding?: string
  /** Targets the owner has that this chat cannot use, with the reason. */
  unavailable?: readonly UnavailableTarget[]
  list(): Promise<DelegationRow[]>
  /** Follow up on an earlier delegation; `undefined` for an id this chat does not know. */
  continueRun(id: string, request: StartRequest): Promise<StartedDelegation | undefined>
  stop(id: string): Promise<boolean>
}

type Args = Record<string, unknown>

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false,
})

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''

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
      try {
        return JSON.stringify(await run((args ?? {}) as Args, exec as DelegateExec))
      } catch (error: unknown) {
        if (error instanceof DelegationRefusal) return JSON.stringify({ error: error.message })
        throw error
      }
    },
  } as ToolDefinition
}

/** A target that waited returns its answer; one that did not returns the id to follow up with. */
function outcome(started: StartedDelegation): Record<string, unknown> {
  if (started.answer === undefined) return { started: true, id: started.id }
  return { id: started.id, answer: started.answer, ...(started.stopReason !== undefined && started.stopReason !== 'completed' ? { stop_reason: started.stopReason } : {}) }
}

/**
 * Register `delegate` and `delegations` on a session's agent scope. An empty target list registers neither.
 * @param ctx - agent-scoped Cordis context (tool registrations may be filtered by the agent's mask).
 * @param deps - the targets and the ledger operations.
 */
export function mountDelegation(ctx: Context, deps: DelegationToolDeps): void {
  const { targets } = deps
  if (targets.length === 0) return
  ctx.tools.register(tool(
    'delegate',
    describeTargets(targets, deps.preferredCoding, deps.unavailable),
    object({
      to: { type: 'string', description: 'Who does the work: a label from the list. Leave out when continuing.' },
      task: { type: 'string', minLength: 1, description: 'A complete, self-contained task; when continuing, what to do next.' },
      continue: { type: 'string', description: 'The id of an earlier delegation to follow up on.' },
      model: { type: 'string', description: 'A model for a helper or coding tool; leave out for its default.' },
    }, ['task']),
    async (args, exec) => {
      const task = text(args.task)
      if (task === '') return { error: 'task must not be empty' }
      const continueId = text(args.continue)
      const model = text(args.model)
      if (continueId !== '') {
        const started = await deps.continueRun(continueId, { task, continueId, ...(model === '' ? {} : { model }), exec })
        if (started === undefined) return { error: `No delegation with id "${continueId}" in this chat. Call delegations to see them.` }
        return outcome(started)
      }
      const target = resolveTarget(targets, text(args.to), deps.unavailable)
      if ('error' in target) return { error: target.error }
      if (model !== '' && !target.acceptsModel) {
        return { error: target.kind === 'fork' ? "A fork keeps this chat's model." : `${target.label} does not take a model.` }
      }
      return outcome(await target.start({ task, ...(model === '' ? {} : { model }), exec }))
    },
  ))
  ctx.tools.register(tool(
    'delegations',
    'List what this chat has delegated and its state. With `stop` (an id) ends that delegation; with `find` (words) searches the targets by name or purpose.',
    object({
      stop: { type: 'string', description: 'The id of a delegation to stop.' },
      find: { type: 'string', description: 'Words to search the targets for.' },
    }),
    async (args) => {
      const find = text(args.find)
      if (find !== '') return { targets: findTargets(targets, find).map(target => ({ label: target.label, description: target.description })) }
      const stop = text(args.stop)
      if (stop !== '') return await deps.stop(stop) ? { stopped: true, id: stop } : { error: `No running delegation with id "${stop}".` }
      return { delegations: await deps.list() }
    },
  ))
}
