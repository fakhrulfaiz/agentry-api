/**
 * Claude Code as the brain of a chat: in the chat's sandbox, or without one in a locked room on the server (`room.ts`). The plugin `@agentry/brains` asks and keeps the answer and every step
 * in the chat itself; this starts the agent the way every coding run starts. Without the plugin nothing here is used, and
 * a chat's brain answers in runs beside it (`direct.ts`).
 */
import type { OAIAgent } from '../types.ts'
import type { CodingToolId, PlanWindow } from './adapter.ts'
import { sandboxAdapter } from './acp-sandbox.ts'
import { codingHost } from './host.ts'
import type { Rooms } from './room.ts'
import { answerInSandbox, codingProvider, CodingError, mountRunner, SandboxBusyError } from './run.ts'
import type { CodingStep } from './runs.ts'

/** DSH's provider id of the plugin. */
export const BRAIN_PROVIDER = 'brain'

/** The agents that answer inside a chat; the others still answer in runs beside it. */
export const CHAT_BRAINS: readonly CodingToolId[] = ['claude-code']

/** The part of the plugin's contract used here (`@agentry/brains`, `src/types.ts`). */
export type BrainStep = (
  | { kind: 'call'; id: string; call: string; name: string; input: string; at: number }
  | { kind: 'result'; id: string; call: string; output: string; failed?: boolean; at: number }
  | { kind: 'said'; id: string; text: string; at: number }
) & { parent?: string }
interface Question { chat: string; model?: string; text: string; earlier?: string; resume?: string; signal: AbortSignal }
type End = { ok: true; answer: string; usage?: { input: number; output: number; cached: number } } | { ok: false; problem: string; lost?: boolean }
export interface Brain { id: string; name: string; answer(question: Question, out: { step(step: BrainStep): void; session(id: string): void }): Promise<End> }
export interface Brains { register(brain: Brain): () => void }

export interface ChatBrainDeps {
  /** Where a chat works and what its agent was told; `undefined` for a chat that is gone. */
  chatOf(chat: string): Promise<{ owner: string; cwd: string; sandboxId: string | undefined; agent: Pick<OAIAgent, 'instructions'>; notes: string | undefined } | undefined>
  /** The server's rooms, for a chat without a sandbox. Absent: such a chat cannot have this brain. */
  rooms?: Pick<Rooms, 'works' | 'enter'> | undefined
  keepPlan(owner: string, tool: CodingToolId, plan: PlanWindow[]): Promise<void>
  warn(message: string): void
}

/** The DSH model a chat's agent runs on when its brain answers in the chat; `undefined` for every other agent. */
export function brainRoute(agent: Pick<OAIAgent, 'brain'>): { provider: string; model: string } | undefined {
  const { brain } = agent
  return brain?.in_chat === true ? { provider: BRAIN_PROVIDER, model: `brain/${brain.tool}${brain.model == null ? '' : `@${brain.model}`}` } : undefined
}

export function stepOf(step: CodingStep): BrainStep {
  const parent = step.parent === undefined ? {} : { parent: step.parent }
  if (step.kind === 'tool_call') return { kind: 'call', id: step.id, call: step.call_id, name: step.name, input: step.arguments, at: step.at, ...parent }
  if (step.kind === 'tool_output') return { kind: 'result', id: step.id, call: step.call_id, output: step.output, ...(step.failed === true ? { failed: true } : {}), at: step.at, ...parent }
  return { kind: 'said', id: step.id, text: step.text, at: step.at, ...parent }
}

/** What the agent reads. A new session first gets what the chat's agent was told and what was said before. */
export function taskOf(question: Pick<Question, 'text' | 'earlier' | 'resume'>, about: { instructions?: string | null | undefined; notes: string | undefined }): string {
  const parts = question.resume !== undefined ? [] : [
    about.instructions?.trim() ? `Instructions for this chat:\n${about.instructions.trim()}` : undefined,
    about.notes,
  ]
  if (question.earlier !== undefined) parts.push(`Said in this chat before, without you:\n${question.earlier}`)
  const before = parts.filter(part => part !== undefined)
  return before.length === 0 ? question.text : [...before, `The new message:\n${question.text}`].join('\n\n')
}

export function chatBrain(tool: CodingToolId, deps: ChatBrainDeps): Brain {
  const name = sandboxAdapter(tool)?.name ?? tool
  return {
    id: tool,
    name,
    async answer(question, out) {
      const chat = await deps.chatOf(question.chat)
      const host = codingHost()
      if (chat === undefined || host === undefined) return { ok: false, problem: `${name} is not available on this server.` }
      const { rooms } = deps
      if (chat.sandboxId === undefined && await rooms?.works() !== true) return { ok: false, problem: `${name} needs a sandbox. Start a new chat with one.` }
      const model = question.model ?? await host.defaultModel(chat.owner, tool)
      try {
        const answer = (place: string) => answerInSandbox(place, {
          chat: question.chat, cwd: chat.cwd, tool, model, resume: question.resume, signal: question.signal,
          task: taskOf(question, { instructions: chat.agent.instructions, notes: chat.notes }),
        }, { step: (step) => { out.step(stepOf(step)) }, session: (id) => { out.session(id) } })
        const end = chat.sandboxId !== undefined ? await answer(chat.sandboxId) : await rooms!.enter(question.chat, tool, chat.cwd, question.signal, async (subprocess) => {
          const place = `room:${question.chat}`
          const leave = mountRunner(place, codingProvider({ name: place, owner: chat.owner, sandboxId: place, isRoom: true, subprocess, logger: { warn: deps.warn } }))
          try { return await answer(place) } finally { leave() }
        })
        if (end.plan.length > 0) await deps.keepPlan(chat.owner, tool, end.plan).catch((error: unknown) => { deps.warn(`coding: could not keep plan windows: ${error instanceof Error ? error.name : 'error'}`) })
        if (!end.ok) return { ok: false, problem: end.reason, ...(end.lost ? { lost: true } : {}) }
        const { usage } = end
        return { ok: true, answer: end.answer, ...(usage === undefined ? {} : { usage: { input: usage.input_tokens, output: usage.output_tokens, cached: usage.cached_tokens } }) }
      } catch (error: unknown) {
        if (question.signal.aborted) return { ok: false, problem: `${name} was stopped.` }
        if (error instanceof CodingError || error instanceof SandboxBusyError) return { ok: false, problem: error.message }
        deps.warn(`coding: ${tool} could not answer chat ${question.chat}: ${error instanceof Error ? error.message : 'error'}`)
        return { ok: false, problem: `${name} could not be started.` }
      }
    },
  }
}

/**
 * A chat's agent with its brain marked as answering in the chat, where it can: a place it works in, an agent of `mounted`, and not a
 * bot's chat (bots still ask their brain themselves, `room-direct.ts`).
 */
export function settleChatBrain(agent: OAIAgent, chat: { mounted: ReadonlySet<string>; hasPlace: boolean; isBotChat: boolean }): OAIAgent {
  if (agent.brain == null) return agent
  const { in_chat: _asked, ...brain } = agent.brain
  const answers = chat.hasPlace && !chat.isBotChat && chat.mounted.has(brain.tool)
  return { ...agent, brain: answers ? { ...brain, in_chat: true } : brain }
}
