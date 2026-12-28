/**
 * Runs of coding tools (Claude Code, Codex, ...) that a session delegated to. DSH starts an external coding agent without
 * a child Session, so `GET /sessions/{id}/subagents` would never list it; each run is kept as a row (`external_runs`)
 * and shown as a synthetic subagent: one turn, the task as its user message, the final answer (or the failure reason)
 * as its assistant message. Live changes reach the parent's stream as `agent.session.subagent.*` events.
 */
import type { StepPicture } from './step-pictures.ts'
import type { OAIItemTiming, OAIOutputImagePart, OAISessionItem, OAISubagent, OAITurn } from '../types.ts'
import type { CodingToolId, PlanWindow, RunUsage } from './adapter.ts'
import { settleWindows } from './usage.ts'

/** The tool name of the one-shot helper this module replaced; chats that used it still hold its calls. */
export const LEGACY_CODING_TOOL = 'subagent_claude_code'

/** A bounded step parsed from a coding tool's output. */
export type CodingStep = (
  | { id: string; kind: 'tool_call'; call_id: string; name: string; arguments: string; at: number }
  | { id: string; kind: 'tool_output'; call_id: string; output: string; failed?: boolean; at: number; /** Only between the program and `keepPictures`. */ pictures?: StepPicture[]; images?: OAIOutputImagePart[] }
  | { kind: 'message'; id: string; text: string; at: number }
) & {
  /** The call that started the tool's own helper this step belongs to; absent for the tool's own steps. */
  parent?: string
}

/** A file a run changed, with the lines it added and removed. */
export interface ChangedFile { path: string; added: number; removed: number }

/** Why a run did not complete, in a form a program can act on (the sentence is `error`). */
export type RunFailure = 'limit' | 'signed_out' | 'lost_session' | 'timeout' | 'other'

/** One delegated run. Times are epoch seconds. */
export interface ExternalRun {
  /** The run's id (what `delegate` returns and `continue` takes). */
  id: string
  object: 'external_run'
  /** The chat the run belongs to; a run a helper started is stored on the helper's chat. */
  session_id: string
  /** Display name of the tool. */
  name: string
  provider: CodingToolId
  model?: string
  prompt: string
  /** `interrupted`: the API restarted while it ran; continue it to carry on. */
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  created_at: number
  closed_at?: number
  /** The final answer of a completed run. */
  answer?: string
  /** A readable reason when the run did not complete. */
  error?: string
  /** The kind of failure; absent for a run that completed or was stopped. */
  failure?: RunFailure
  /** Tokens and the tool's cost estimate; absent when the tool reported none. Never part of Agentry's usage or limits. */
  usage?: RunUsage
  /** The plan windows the tool reported during the run. */
  plan?: PlanWindow[]
  /** Steps parsed from the CLI's stdout while the run was active. */
  steps?: CodingStep[]
  /** The tool's own session id (what a continuation resumes); set once the CLI was spawned. */
  transcript_id?: string
  /** The run this one follows up. */
  continues?: string
  /** The helper or saved agent that started it, when it was not the chat itself. */
  parent_subagent_id?: string
  /** Files the run changed, per repository under the workspace; absent without a repository. */
  changes?: ChangedFile[]
  /** Web pages (HTML files) it wrote, relative to the workspace. */
  pages?: string[]
  /** The result has not yet been told to the model (a run the user started directly). */
  unreported?: boolean
  /** The user sent the task straight to the tool (not a delegation by the model). */
  direct?: boolean
  /** The tool is who thinks in this chat (its brain), so this is the reply itself and not work handed over. */
  brain?: boolean
  /** The tool called the chat's browser through its relay (`browser-relay.ts`), whatever it named the call. */
  used_browser?: boolean
}

/**
 * The subagent resource of a run.
 * @param run - the stored run.
 * @param now - epoch seconds; a plan window that has reset by then is shown without a share used.
 */
export function runResource(run: ExternalRun, now: number = Math.floor(Date.now() / 1000)): OAISubagent {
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
    task: run.prompt,
    direct: run.direct === true,
    brain: run.brain === true,
    ...(run.used_browser === true || (run.steps ?? []).some(step => step.kind === 'tool_call' && step.name.startsWith('mcp__browser__')) ? { used_browser: true } : {}),
    run_status: run.status,
    failure: run.failure ?? null,
    usage: run.usage ?? null,
    plan: settleWindows(run.plan ?? [], now),
    changes: run.changes ?? [],
    ...(run.pages === undefined ? {} : { pages: run.pages }),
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
    status: run.status === 'running' ? 'in_progress' : run.status === 'interrupted' ? 'failed' : run.status,
    created_at: run.created_at,
    started_at: run.created_at,
    completed_at: run.closed_at ?? null,
    subagent_id: run.id,
    error: failed || run.status === 'interrupted' ? { code: failed ? 'coding_failed' : 'coding_interrupted', message: run.error ?? (failed ? `${run.name} failed` : `${run.name} was interrupted by a restart`) } : null,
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
 * needs its own message, before the answer, so that the answer stays the last thing said.
 */
export function finalizeRun(run: ExternalRun, answer: string, installNote?: string): ExternalRun {
  const lastMessage = [...(run.steps ?? [])].reverse().find((step): step is Extract<CodingStep, { kind: 'message' }> => step.kind === 'message' && step.parent === undefined)
  if (lastMessage?.text !== answer) {
    return { ...run, answer: installNote === undefined || run.brain === true ? answer : `${installNote}\n\n${answer}` }
  }
  const steps = installNote === undefined
    ? run.steps
    : (run.steps ?? []).flatMap(step => step === lastMessage ? [{ id: `item_${run.id}_install_note`, kind: 'message' as const, text: boundNote(installNote), at: lastMessage.at }, step] : [step])
  const base: ExternalRun = { ...run }
  delete base.answer
  return { ...base, ...(steps === undefined ? {} : { steps }) }
}

/**
 * When each step began and ended, by step id, from the times the steps arrived. The tool worked on a message since the step
 * before it (of the same helper), so that is where the message begins.
 */
function stepTimes(run: ExternalRun): Map<string, OAIItemTiming> {
  const times = new Map<string, OAIItemTiming>()
  const calls = new Map<string, OAIItemTiming>()
  const last = new Map<string | undefined, number>([[undefined, run.created_at]])
  for (const step of run.steps ?? []) {
    const at = step.at * 1000
    if (step.kind === 'tool_call') {
      const timing: OAIItemTiming = { started_at_ms: at }
      times.set(step.id, timing)
      calls.set(step.call_id, timing)
    } else if (step.kind === 'tool_output') {
      times.set(step.id, { completed_at_ms: at })
      const call = calls.get(step.call_id)
      if (call !== undefined) call.completed_at_ms = at
    } else {
      times.set(step.id, { started_at_ms: (last.get(step.parent) ?? step.at) * 1000, completed_at_ms: at })
    }
    last.set(step.parent, step.at)
    // A helper starts with its call.
    if (step.kind === 'tool_call' && !last.has(step.call_id)) last.set(step.call_id, step.at)
  }
  return times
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
    timing: { completed_at_ms: run.created_at * 1000 },
    turn_id: turn,
    subagent_id: run.id,
  } as OAISessionItem & { subagent_id: string }]
  const steps = run.steps ?? []
  const times = stepTimes(run)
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
            ...(step.images === undefined ? {} : { images: step.images }),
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
    items.push({ ...item, timing: times.get(step.id), ...(step.parent === undefined ? {} : { parent_call_id: step.parent }) } as OAISessionItem & { subagent_id: string })
  }
  const text = run.status === 'completed' ? run.answer : run.status === 'running' ? undefined : run.error
  if (text !== undefined && text !== '') {
    items.push({
      id: `item_${run.id}_answer`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
      status: 'completed',
      ...(run.closed_at === undefined ? {} : { timing: { started_at_ms: Math.min(steps.at(-1)?.at ?? run.created_at, run.closed_at) * 1000, completed_at_ms: run.closed_at * 1000 } }),
      turn_id: turn,
      subagent_id: run.id,
    } as OAISessionItem & { subagent_id: string })
  }
  return items
}

/**
 * DSH's tool call item keeps the status `in_progress` in the log even after the call was answered. The call that
 * started the old Claude Code helper is answered at once (`started subagent <id>`), so once its output is in the list it
 * is completed.
 * @param items - a page of session items.
 * @returns the items with those calls completed.
 */
export function settleCodingCalls<T extends { type: string }>(items: readonly T[]): T[] {
  const answered = new Set(items.flatMap(item => item.type === 'function_call_output' ? [(item as unknown as { call_id: string }).call_id] : []))
  return items.map((item) => {
    const call = item as unknown as { name?: string; call_id?: string; status?: string }
    return item.type === 'function_call' && call.name === LEGACY_CODING_TOOL && call.status === 'in_progress' && call.call_id !== undefined && answered.has(call.call_id)
      ? { ...item, status: 'completed' }
      : item
  })
}
