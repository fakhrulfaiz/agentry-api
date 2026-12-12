/**
 * `learn_skill`: how the agent saves the skill it wrote for a `/learn` request
 * (`POST /agents/{agent_id}/learning/learn`). The tool is on every chat of an agent that learns, but it
 * answers only in a chat the learn route started, so an ordinary chat cannot stage a skill with it.
 * The checks, the quarantine and the review rule are the plugin service's: the same as the review fork's.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { LEARN_TOOL, LEARN_TOOL_DESCRIPTION, LEARN_TOOL_PARAMETERS } from './self-learning/learn.ts'
import type { SelfLearningService } from './self-learning/contract.ts'

/** Chats the learn route started and that have not saved a skill yet. */
const learnSessions = new Set<string>()

/** Let `learn_skill` save once in this chat. */
export function armLearnSession(sessionId: string): void {
  learnSessions.add(sessionId)
}

export interface LearnToolDeps {
  owner: OwnerId
  agentId: string
  memory: boolean
  autoApprove: boolean
  sessionId?: string | undefined
  service: () => SelfLearningService | undefined
}

/** Register `learn_skill` on an agent scope for a saved agent that learns. */
export function mountLearnTool(agentCtx: Context, deps: LearnToolDeps): void {
  const definition = {
    name: LEARN_TOOL,
    description: LEARN_TOOL_DESCRIPTION,
    parameters: LEARN_TOOL_PARAMETERS,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const sessionId = deps.sessionId
      if (sessionId === undefined || !learnSessions.has(sessionId)) {
        return JSON.stringify({ ok: false, message: 'learn_skill is only for a chat started with /learn; there is nothing to save here' })
      }
      const service = deps.service()
      if (service === undefined) return JSON.stringify({ ok: false, message: 'self-learning is not available' })
      const result = await service.learnSkill({
        principal: { kind: 'owner', id: deps.owner },
        agent: { agentId: deps.agentId, memory: deps.memory, autoApprove: deps.autoApprove },
        sessionId,
        args: (args ?? {}) as Record<string, unknown>,
      })
      if (result.ok) learnSessions.delete(sessionId)
      return JSON.stringify(result)
    },
  } as unknown as ToolDefinition
  agentCtx.tools.register(definition)
}
