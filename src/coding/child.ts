/**
 * The `delegate` a helper gets inside a sandbox: coding tools only, and it waits for the answer. A plain helper never
 * passes through the chat's own setup, so the sandbox preset registers this one for it. It refuses a chat itself (a
 * chat has its own `delegate`) and a helper whose chat has coding delegation off.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { DelegationLedger } from '../delegation/ledger.ts'
import { DelegationRefusal, resolveTarget, type Target } from '../delegation/targets.ts'
import { liveDelegationDepth, type DelegateExec } from '../mount-delegate-tools.ts'
import { codingHost } from './host.ts'
import { codingTargets } from './targets.ts'

/**
 * @param agent - the live agent making the call.
 * @returns the coding targets a helper may use: none for a chat itself, without a host, or when its chat turned them off.
 */
export async function childCodingTargets(ctx: Context, sandboxId: string, agent: unknown): Promise<Target[]> {
  const host = codingHost()
  if (host === undefined || liveDelegationDepth(agent) === 0) return []
  const sessionId = String((agent as { session?: { id?: unknown } } | undefined)?.session?.id ?? '')
  const chat = host.chats.get(host.rootSession(sessionId))
  if (chat === undefined) return []
  return codingTargets({ owner: chat.owner as never, sandboxId, delegation: chat.delegation, signedIn: await host.signedIn(chat.owner), wait: true, agentCtx: ctx, ledger: new DelegationLedger() })
}

/** @returns the tool and its step-time condition (a helper whose chat may use a coding tool). */
export function childDelegate(ctx: Context, sandboxId: string): { definition: ToolDefinition; when: (context: { agent: unknown }) => Promise<boolean> } {
  const definition = {
    name: 'delegate',
    description: 'Hand a coding task to a coding tool in this sandbox and wait for its answer. `to` is the tool name (for example claude-code).',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'The coding tool.' },
        task: { type: 'string', minLength: 1, description: 'A complete, self-contained task.' },
        model: { type: 'string', description: 'A model for the tool; leave out for its default.' },
      },
      required: ['to', 'task'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args: unknown, exec?: unknown) {
      const { to, task, model } = (args ?? {}) as { to?: unknown; task?: unknown; model?: unknown }
      const run = exec as DelegateExec
      try {
        const targets = await childCodingTargets(ctx, sandboxId, run.agent)
        if (targets.length === 0) return JSON.stringify({ error: 'No coding tool is available to you here.' })
        const target = resolveTarget(targets, typeof to === 'string' ? to : '')
        if ('error' in target) return JSON.stringify({ error: target.error })
        const started = await target.start({ task: typeof task === 'string' ? task.trim() : '', ...(typeof model === 'string' && model.trim() !== '' ? { model: model.trim() } : {}), exec: run })
        return JSON.stringify({ id: started.id, answer: started.answer, ...(started.stopReason !== undefined && started.stopReason !== 'completed' ? { stop_reason: started.stopReason } : {}) })
      } catch (error: unknown) {
        if (error instanceof DelegationRefusal) return JSON.stringify({ error: error.message })
        throw error
      }
    },
  } as unknown as ToolDefinition
  return { definition, when: async ({ agent }) => (await childCodingTargets(ctx, sandboxId, agent)).length > 0 }
}
