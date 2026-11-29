/**
 * Runs of Claude Code that a session delegated to. DSH starts an external coding agent without a child Session, so
 * `GET /sessions/{id}/subagents` would never list it; each run is kept as a row (`external_runs`) and shown as a
 * synthetic subagent: one turn, the task as its user message, the final answer (or the failure reason) as its
 * assistant message. Live changes reach the parent's stream as `agent.session.subagent.*` events.
 */
import { CLAUDE_CODE_TOOL } from './host.ts'
import type { OAISessionItem, OAISubagent, OAITurn } from '../types.ts'

/** One delegated run. Times are epoch seconds. */
export interface ExternalRun {
  /** The id DSH reports in `started subagent <id>`. */
  id: string
  object: 'external_run'
  session_id: string
  /** Display name of the helper. */
  name: string
  provider: 'claude-code'
  prompt: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  created_at: number
  closed_at?: number
  /** The final answer of a completed run. */
  answer?: string
  /** A readable reason when the run did not complete. */
  error?: string
}

/** Name shown on the helper card. */
export const CLAUDE_CODE_NAME = 'Claude Code'

/** The subagent resource of a run. */
export function runResource(run: ExternalRun): OAISubagent {
  return {
    id: run.id,
    object: 'agent.session.subagent',
    session_id: run.id,
    parent_session_id: run.session_id,
    status: run.status === 'running' ? 'active' : 'closed',
    created_at: run.created_at,
    ...(run.closed_at === undefined ? {} : { closed_at: run.closed_at }),
    model: null,
    name: run.name,
    provider: run.provider,
  }
}

const turnId = (run: ExternalRun): string => `turn_${run.id}`

/** The run's single turn. */
export function runTurn(run: ExternalRun, agentId: string): OAITurn {
  const failed = run.status === 'failed'
  return {
    id: turnId(run),
    object: 'agent.session.turn',
    session_id: run.id,
    agent_id: agentId,
    status: run.status === 'running' ? 'in_progress' : run.status,
    created_at: run.created_at,
    started_at: run.created_at,
    completed_at: run.closed_at ?? null,
    subagent_id: run.id,
    error: failed ? { code: 'claude_code_failed', message: run.error ?? 'Claude Code failed' } : null,
    usage: null,
  }
}

/** The run's items: the task, then the answer or the failure reason once it ended. */
export function runItems(run: ExternalRun): Array<OAISessionItem & { subagent_id: string }> {
  const turn = turnId(run)
  const items: Array<OAISessionItem & { subagent_id: string }> = [{
    id: `item_${run.id}_user`,
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: run.prompt }],
    status: 'completed',
    turn_id: turn,
    subagent_id: run.id,
  } as OAISessionItem & { subagent_id: string }]
  const text = run.status === 'completed' ? run.answer : run.status === 'running' ? undefined : run.error
  if (text !== undefined && text !== '') {
    items.push({
      id: `item_${run.id}_answer`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
      status: 'completed',
      turn_id: turn,
      subagent_id: run.id,
    } as OAISessionItem & { subagent_id: string })
  }
  return items
}

/**
 * DSH's tool call item keeps the status `in_progress` in the log even after the call was answered. The call that
 * started Claude Code is answered at once (`started subagent <id>`), so once its output is in the list it is completed.
 * @param items - a page of session items.
 * @returns the items with those calls completed.
 */
export function settleClaudeCodeCalls<T extends { type: string }>(items: readonly T[]): T[] {
  const answered = new Set(items.flatMap(item => item.type === 'function_call_output' ? [(item as unknown as { call_id: string }).call_id] : []))
  return items.map((item) => {
    const call = item as unknown as { name?: string; call_id?: string; status?: string }
    return item.type === 'function_call' && call.name === CLAUDE_CODE_TOOL && call.status === 'in_progress' && call.call_id !== undefined && answered.has(call.call_id)
      ? { ...item, status: 'completed' }
      : item
  })
}
