/**
 * Runs of Claude Code that a session delegated to. DSH starts an external coding agent without a child Session, so
 * `GET /sessions/{id}/subagents` would never list it; each run is kept as a row (`external_runs`) and shown as a
 * synthetic subagent: one turn, the task as its user message, the final answer (or the failure reason) as its
 * assistant message. Live changes reach the parent's stream as `agent.session.subagent.*` events.
 */
import { CLAUDE_CODE_TOOL } from './host.ts'
import type { OAISessionItem, OAISubagent, OAITurn } from '../types.ts'

/** A bounded step parsed from the Claude Code CLI's SDK stdout. */
export type ClaudeCodeStep =
  | { id: string; kind: 'tool_call'; call_id: string; name: string; arguments: string; at: number }
  | { id: string; kind: 'tool_output'; call_id: string; output: string; failed?: boolean; at: number }
  | { kind: 'message'; id: string; text: string; at: number }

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
  /** Steps parsed from the CLI's stdout while the run was active. */
  steps?: ClaudeCodeStep[]
  /** CLI session id used by `claude --resume`; set only once the CLI was spawned. */
  transcript_id?: string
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
    ...(run.transcript_id === undefined ? {} : { transcript_id: run.transcript_id }),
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

const NOTE_LIMIT = 8 * 1024
const TRUNCATED = '… (truncated)'

/** Byte-bounded, like the step caps, so a multibyte install note cannot exceed the advertised size. */
const boundNote = (text: string): string => {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= NOTE_LIMIT) return text
  const suffix = Buffer.from(TRUNCATED, 'utf8')
  const head = bytes.subarray(0, NOTE_LIMIT - suffix.length).toString('utf8').replace(/\uFFFD$/u, '')
  return `${head}${TRUNCATED}`
}

/**
 * Absorb the CLI's final answer into the live steps when it was already shown as a message. An install note still
 * needs its own message, because DSH did not see it before the result.
 */
export function finalizeClaudeRun(run: ExternalRun, answer: string, installNote?: string): ExternalRun {
  const lastMessage = [...(run.steps ?? [])].reverse().find(step => step.kind === 'message')
  if (lastMessage?.text !== answer) {
    return { ...run, answer: installNote === undefined ? answer : `${installNote}\n\n${answer}` }
  }
  const steps = installNote === undefined
    ? run.steps
    : [...(run.steps ?? []), { id: `item_${run.id}_install_note`, kind: 'message' as const, text: boundNote(installNote), at: lastMessage.at }]
  const base: ExternalRun = { ...run }
  delete base.answer
  return { ...base, ...(steps === undefined ? {} : { steps }) }
}

/** The run's items: the task, its bounded steps, then the answer or failure reason once it ended. */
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
  const steps = run.steps ?? []
  const answered = new Set(steps.flatMap(step => step.kind === 'tool_output' ? [step.call_id] : []))
  for (const step of steps) {
    const item = step.kind === 'tool_call'
      ? {
          id: step.id,
          type: 'function_call',
          name: step.name,
          call_id: step.call_id,
          arguments: step.arguments,
          status: answered.has(step.call_id) ? 'completed' : 'in_progress',
          turn_id: turn,
          subagent_id: run.id,
        }
      : step.kind === 'tool_output'
        ? {
            id: step.id,
            type: 'function_call_output',
            call_id: step.call_id,
            output: step.output,
            status: step.failed === true ? 'failed' : 'completed',
            ...(step.failed === true ? { error: step.output } : {}),
            turn_id: turn,
            subagent_id: run.id,
          }
        : {
            id: step.id,
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: step.text }],
            status: 'completed',
            turn_id: turn,
            subagent_id: run.id,
          }
    items.push(item as OAISessionItem & { subagent_id: string })
  }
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
