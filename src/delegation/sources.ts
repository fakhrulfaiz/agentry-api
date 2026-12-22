/**
 * Target sources that run on DSH's subagent service: the plain helper, the fork, and saved agents. Each start goes
 * through `subagents.startActivation()`, so cards, approvals, limits and history keep working; the ledger remembers
 * the child for `delegations`, `continue` and `stop`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DelegateTarget } from '../delegate-catalog.ts'
import { startChild, subagentsOf, type DelegateExec, type DelegateStart } from '../mount-delegate-tools.ts'
import type { DelegationLedger } from './ledger.ts'
import { DelegationRefusal, type Target } from './targets.ts'

/** A short card title from the task: its first line, cut. */
export function taskLabel(task: string): string {
  const line = task.trim().split('\n')[0] ?? ''
  return line.length > 60 ? `${line.slice(0, 57)}...` : line
}

/** Remember a started DSH child: its follow-up goes to the child's inbox, its stop interrupts it as the parent's descendant. */
function track(agentCtx: Context, ledger: DelegationLedger, kind: Target['kind'], label: string, exec: DelegateExec, started: DelegateStart): void {
  const parent = exec.agent as Agent
  const child = started.childId as SessionId
  ledger.add({
    id: started.childId,
    label,
    kind,
    async continueWith(request) {
      await subagentsOf(agentCtx).sendMessage(parent, child, [{ type: 'text', text: request.task }], { signal: request.exec.signal })
      // The follow-up is open work until the child has delivered its answer: DSH's own join of the parent's children ends
      // after that delivery (a close at the child's session disposal would come just before the parent is woken).
      ledger.reopen(started.childId)
      const done = (): void => { ledger.settled(started.childId) }
      const subagents = subagentsOf(agentCtx)
      void subagents.waitForTreeWork(subagents.rootOf(parent)).then(done, done)
      return { id: started.childId }
    },
    async stop() {
      subagentsOf(agentCtx).interrupt(child, { kind: 'ancestor', agent: parent })
    },
  }, started.result)
}

/**
 * A fresh helper; it sees only the task.
 * @param refuseModel - why a model the caller named cannot run a helper.
 */
export function helperTarget(agentCtx: Context, ledger: DelegationLedger, refuseModel: (model: string) => string | undefined = () => undefined): Target {
  return {
    kind: 'helper',
    id: 'helper',
    label: 'helper',
    aliases: [],
    description: 'A fresh helper with your tools; it sees only the task. Takes a model.',
    acceptsModel: true,
    async start({ task, model, exec }) {
      const refused = model === undefined ? undefined : refuseModel(model)
      if (refused !== undefined) throw new DelegationRefusal(refused)
      const started = await startChild(agentCtx, { provider: 'spawn', label: taskLabel(task), ...(model === undefined ? {} : { model }), delivery: 'parent' }, task, exec)
      track(agentCtx, ledger, 'helper', 'helper', exec, started)
      return { id: started.childId }
    },
  }
}

/** A helper that starts with this whole conversation and this chat's model. */
export function forkTarget(agentCtx: Context, ledger: DelegationLedger): Target {
  return {
    kind: 'fork',
    id: 'fork',
    label: 'fork',
    aliases: [],
    description: 'A helper that starts with this whole conversation.',
    acceptsModel: false,
    async start({ task, exec }) {
      const started = await startChild(agentCtx, { provider: 'fork', label: taskLabel(task), delivery: 'parent' }, task, exec)
      track(agentCtx, ledger, 'fork', 'fork', exec, started)
      return { id: started.childId }
    },
  }
}

/**
 * One target per saved agent the chat may delegate to.
 * @param start - acquires the agent's preset lease and starts it (the caller owns the lease).
 */
export function agentTargets(agentCtx: Context, ledger: DelegationLedger, agents: readonly DelegateTarget[], start: (target: DelegateTarget, task: string, exec: DelegateExec) => Promise<DelegateStart>): Target[] {
  return agents.map((agent): Target => ({
    kind: 'agent',
    id: agent.id,
    label: agent.label,
    aliases: [agent.name, agent.id],
    description: agent.description,
    acceptsModel: false,
    async start({ task, exec }) {
      const started = await start(agent, task, exec)
      track(agentCtx, ledger, 'agent', agent.label, exec, started)
      return { id: started.childId }
    },
  }))
}
