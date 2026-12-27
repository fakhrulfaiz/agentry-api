/**
 * `@agentry/api/delegate-runtime`: the plugin row inside a saved agent's
 * delegation preset. It mounts that agent's own session composition into the
 * child scope, minus the delegation tool and parent-session-bound state.
 */
import type { Context } from '@deepseek-ai/cordis'
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { delegateRuntimeHost, setHelperAgent, type DelegateRuntimeConfig } from './host.ts'

export const name = 'agentry-delegate-runtime'
/** Services the agent setup reads from the child scope; without them Cordis refuses the property reads. */
export const inject = ['tools', 'systemPrompt']
export type Config = DelegateRuntimeConfig

/**
 * DSH's generic delegated-child prompt says approvals are impossible. This
 * preset exists only for saved-agent delegation, where the Agents API approval
 * bridge shows the child's request on the parent chat, so replace that one
 * contribution after DSH has registered it.
 */
const DELEGATED_APPROVAL_CONTEXT = 'You are a delegated subagent: your permission scope was fixed when you were started and cannot be '
  + 'widened from inside this session. If an operation needs approval, ask for it; the request appears in the parent chat for the '
  + 'user to answer. After a rejection, do not retry the denied operation; state the limitation in your reply so the delegating '
  + 'agent can handle it.'

/**
 * @param ctx - the child agent's scoped context.
 * @param config - owner, saved agent id and any inherited sandbox.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const host = delegateRuntimeHost()
  if (host === undefined) throw new Error('the Agentry API is not running in this process; delegation is unavailable')
  // DSH appends `approval/policy: never` to every delegated child during setup.
  // `agent/created` runs after that, once the child is announced, so asking is
  // possible here and the existing approval bridge can route it to the parent.
  // One setup serves every child that works for this agent at the time, so the words are registered once.
  let isTold = false
  ctx.on('agent/created', ({ agent }) => {
    setApprovalPolicy(agent.session, 'ask')
    setHelperAgent(agent.session.id, config.agentId)
    if (!isTold && ctx.get('systemPrompt') !== undefined) {
      isTold = true
      ctx.systemPrompt.context({
        name: 'subagent:delegation',
        order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
        text: DELEGATED_APPROVAL_CONTEXT,
      })
    }
  })
  await host.applySetup(ctx, config)
}

export default { name, inject, apply }
