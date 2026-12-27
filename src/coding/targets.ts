/**
 * Coding tools as delegation targets. Listed only for a chat that runs in a sandbox, only for the tools the owner has
 * signed in to and the agent may use. A chat starts the run and goes on (`wait: false`); a helper under it waits for the
 * answer (`wait: true`). One run per sandbox: a second is refused while one runs.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { OwnerId } from '../auth/authenticator.ts'
import type { DelegationLedger } from '../delegation/ledger.ts'
import { DelegationRefusal, type StartedDelegation, type StartRequest, type Target, type UnavailableTarget } from '../delegation/targets.ts'
import { subagentsOf, type DelegateExec } from '../mount-delegate-tools.ts'
import { codingProviderName } from '../sandbox/presets.ts'
import type { AgentDelegation } from '../types.ts'
import type { CodingToolId } from './adapter.ts'
import { sandboxAdapter } from './acp-sandbox.ts'
import { MODEL_RUN_LIMIT } from './budget.ts'
import { codingHost } from './host.ts'
import { release, reserve, SandboxBusyError } from './run.ts'

export interface CodingTargetsInput {
  owner: OwnerId
  /** The sandbox the chat runs in; coding tools need one. */
  sandboxId: string | undefined
  /** The agent's delegation setting (`undefined` counts as any). */
  delegation: AgentDelegation | undefined
  /** The tools the owner has signed in to. */
  signedIn: readonly CodingToolId[]
  /** A helper waits for the answer; a chat does not. */
  wait: boolean
  /** The context whose `subagents` starts the run. */
  agentCtx: Context
  /** Where the runs are tracked for `delegations`, `continue` and `stop`. */
  ledger: DelegationLedger
}

/** @returns the tools the agent may use out of the signed-in ones, by its delegation setting. */
export function allowedCoding(delegation: AgentDelegation | undefined, signedIn: readonly CodingToolId[]): CodingToolId[] {
  if (delegation?.mode === 'off') return []
  if (delegation?.mode === 'choose') return signedIn.filter(tool => delegation.agent_ids.includes(tool))
  return [...signedIn]
}

const answerOf = (output: ReadonlyArray<{ type: string; text?: string }>): string => output.map(block => block.type === 'text' ? block.text ?? '' : '').join('')

/** The session id of the live agent in a tool call. */
const sessionOf = (exec: DelegateExec): string => String((exec.agent as { session?: { id?: unknown } } | undefined)?.session?.id ?? '')

/**
 * @returns one target per coding tool the chat can use; none without a sandbox, a host, or any allowed signed-in tool.
 */
export function codingTargets(input: CodingTargetsInput): Target[] {
  const host = codingHost()
  if (input.sandboxId === undefined || host === undefined) return []
  const sandboxId = input.sandboxId
  return allowedCoding(input.delegation, input.signedIn).flatMap((tool): Target[] => {
    const adapter = sandboxAdapter(tool)
    if (adapter === undefined) return []
    const begin = async (request: StartRequest): Promise<StartedDelegation> => {
      const parent = sessionOf(request.exec)
      const root = host.rootSession(parent)
      let continueRun
      if (request.continueId !== undefined) {
        continueRun = await host.findRun(input.owner, root, request.continueId)
        if (continueRun === undefined) throw new DelegationRefusal(`No ${adapter.name} run with id "${request.continueId}" in this chat.`)
        if (continueRun.provider !== tool) throw new DelegationRefusal(`That run was ${continueRun.name}; continue it with ${continueRun.provider}.`)
      }
      if (!host.budget.canStart(root)) {
        throw new DelegationRefusal(`${String(MODEL_RUN_LIMIT)} coding runs were started in this chat since the user last wrote. Do not start another: tell the user what is done and ask whether to go on.`)
      }
      // A model the call names wins; else the owner's default for the tool; else the tool's own.
      const model = request.model ?? await host.defaultModel(input.owner, tool)
      try {
        reserve(sandboxId, { tool, ...(model === undefined ? {} : { model }), ...(continueRun === undefined ? {} : { continueRun }) })
      } catch (error: unknown) {
        if (error instanceof SandboxBusyError) throw new DelegationRefusal(error.message)
        throw error
      }
      try {
        const activation = await subagentsOf(input.agentCtx).startActivation({
          provider: codingProviderName(sandboxId),
          label: adapter.name,
          // No depth or options: the provider takes tool, model and continuation from the reservation.
          parent: request.exec.agent as Agent,
          prompt: [{ type: 'text', text: request.task }],
          signal: request.exec.signal,
          delivery: input.wait ? 'caller' : 'parent',
        })
        host.budget.started(root)
        const id = activation.childId
        if (activation.result !== undefined) host.open.opened(root, id)
        void activation.result?.then(() => { host.open.closed(root, id) }, () => { host.open.closed(root, id) })
        const entry = {
          id,
          label: adapter.name,
          kind: 'coding' as const,
          continueWith: (next: StartRequest) => begin({ ...next, continueId: id }),
          stop: async (): Promise<void> => { subagentsOf(input.agentCtx).interrupt(id, { kind: 'ancestor', agent: request.exec.agent as Agent }) },
        }
        input.ledger.add(entry, activation.result)
        if (!input.wait || activation.result === undefined) return { id }
        const result = await activation.result as { output: Array<{ type: string; text?: string }>; stopReason?: string }
        return { id, answer: answerOf(result.output), ...(result.stopReason === undefined ? {} : { stopReason: result.stopReason }) }
      } catch (error: unknown) {
        release(sandboxId)
        throw error
      }
    }
    return [{
      kind: 'coding',
      id: tool,
      label: tool,
      aliases: [adapter.name],
      description: `${adapter.name} writes and changes code in this sandbox's workspace. Give it the whole task; it reports back the files it changed.`,
      acceptsModel: true,
      start: begin,
    }]
  })
}

/** @returns the signed-in tools the agent may use that a chat without a sandbox cannot, with the reason. */
export function codingNeedsSandbox(delegation: AgentDelegation | undefined, signedIn: readonly CodingToolId[]): UnavailableTarget[] {
  return allowedCoding(delegation, signedIn).flatMap((tool) => {
    const adapter = sandboxAdapter(tool)
    return adapter === undefined ? [] : [{ label: tool, aliases: [adapter.name], reason: `${adapter.name} needs a chat that runs in a sandbox; this chat has none.` }]
  })
}
