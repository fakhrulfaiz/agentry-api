/**
 * Finished turns as traces for another tool (Langfuse, Grafana Tempo, Jaeger, any OTLP receiver), over OTLP/HTTP JSON
 * to the one address an admin set. A trace is the turn; its spans are the model's steps, tool calls and subagents, with
 * the OpenTelemetry `gen_ai` names. Chat text goes only when the admin turned that on. Sending never slows a turn:
 * traces wait in a short queue and are left out when it is full.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { StoredSessionItem } from '../history/projector.ts'
import type { OAITurn } from '../types.ts'
import { maskSecrets } from './logs.ts'

const WAITING = 200
const TIMEOUT_MS = 10_000
const MAX_TEXT = 16_000

export interface TracingTarget { url: string; headers: Record<string, string> }

interface Span {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: 1 | 3
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: Array<{ key: string; value: Record<string, unknown> }>
  status: { code?: 2; message?: string }
}

export interface TurnTrace {
  sessionId: string
  agentId: string | null
  agentName: string | undefined
  model: string
  provider: string
  turn: OAITurn
  items: readonly StoredSessionItem[]
  usage: { input: number; cached: number; output: number } | undefined
}

const hash = (size: number, ...parts: string[]): string => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, size)
/** Milliseconds as nanoseconds, without the rounding a number of that size has. */
const nano = (ms: number): string => `${String(Math.round(ms))}000000`

function attributes(values: Record<string, string | number | boolean | null | undefined>): Span['attributes'] {
  return Object.entries(values).flatMap(([key, value]): Span['attributes'] => {
    if (value === null || value === undefined || value === '') return []
    if (typeof value === 'string') return [{ key, value: { stringValue: value } }]
    if (typeof value === 'boolean') return [{ key, value: { boolValue: value } }]
    return [{ key, value: Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value } }]
  })
}

const cut = (text: string): string => maskSecrets(text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text)
const asText = (value: unknown): string => cut(typeof value === 'string' ? value : JSON.stringify(value) ?? '')
const partsText = (content: ReadonlyArray<{ type: string; text?: string }>): string => content.flatMap(part => part.text === undefined ? [] : [part.text]).join('\n')
const messages = (role: string, text: string): string => JSON.stringify([{ role, parts: [{ type: 'text', content: cut(text) }] }])

/** When a turn began and ended, in milliseconds. Its own times are whole seconds; those of its items are exact. */
export function turnTimes(turn: OAITurn, items: readonly StoredSessionItem[]): { start: number; end: number } {
  const times = items.flatMap((item) => {
    const timing = item.turn_id === turn.id && 'timing' in item ? item.timing : undefined
    return [timing?.started_at_ms, timing?.completed_at_ms].filter((at): at is number => at !== undefined)
  })
  const began = (turn.started_at ?? turn.created_at) * 1000
  const start = times.length === 0 ? began : Math.max(began, Math.min(...times))
  return { start, end: Math.max(start, ...times, (turn.completed_at ?? 0) * 1000) }
}

/** The spans of one turn, the turn itself first. */
export function spansOf(trace: TurnTrace, withText: boolean): Span[] {
  const { turn } = trace
  const traceId = hash(32, trace.sessionId, turn.id)
  const rootId = hash(16, trace.sessionId, turn.id, 'turn')
  const items = trace.items.filter(item => item.turn_id === turn.id)
  const { start, end } = turnTimes(turn, items)
  const said = (role: 'user' | 'assistant'): string => items.flatMap(item => item.type === 'message' && item.role === role && item.subagent_id === undefined ? [partsText(item.content as Array<{ type: string; text?: string }>)] : []).join('\n')
  const failed = turn.status === 'failed'
  const spans: Span[] = [{
    traceId, spanId: rootId, name: `invoke_agent ${trace.agentName ?? 'agent'}`, kind: 1, startTimeUnixNano: nano(start), endTimeUnixNano: nano(end),
    attributes: attributes({
      'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.id': trace.agentId, 'gen_ai.agent.name': trace.agentName, 'gen_ai.conversation.id': trace.sessionId,
      'gen_ai.provider.name': trace.provider, 'gen_ai.request.model': trace.model, 'agentry.turn.status': turn.status,
      'gen_ai.usage.input_tokens': trace.usage?.input, 'gen_ai.usage.output_tokens': trace.usage?.output, 'gen_ai.usage.cache_read.input_tokens': trace.usage?.cached,
      ...(withText ? { 'gen_ai.input.messages': messages('user', said('user')), 'gen_ai.output.messages': messages('assistant', said('assistant')) } : {}),
    }),
    // An error text may quote the chat, so it follows the same switch.
    status: failed ? { code: 2, message: withText ? asText(turn.error?.message ?? 'failed') : turn.error?.code ?? 'failed' } : {},
  }]
  const subagents = new Map<string, Span>()
  const parentOf = (subagentId: string | undefined, from: number, to: number): string => {
    if (subagentId === undefined) return rootId
    let span = subagents.get(subagentId)
    if (span === undefined) {
      span = { traceId, spanId: hash(16, trace.sessionId, turn.id, 'subagent', subagentId), parentSpanId: rootId, name: 'invoke_agent subagent', kind: 1, startTimeUnixNano: nano(from), endTimeUnixNano: nano(to), attributes: attributes({ 'gen_ai.operation.name': 'invoke_agent' }), status: {} }
      subagents.set(subagentId, span)
      spans.push(span)
    }
    if (BigInt(nano(from)) < BigInt(span.startTimeUnixNano)) span.startTimeUnixNano = nano(from)
    if (BigInt(nano(to)) > BigInt(span.endTimeUnixNano)) span.endTimeUnixNano = nano(to)
    return span.spanId
  }
  const outputs = new Map(items.flatMap(item => item.type === 'function_call_output' ? [[item.call_id, item] as const] : []))
  for (const item of items) {
    const timing = 'timing' in item ? item.timing : undefined
    if (timing?.started_at_ms === undefined) continue
    const output = item.type === 'function_call' ? outputs.get(item.call_id) : undefined
    const from = timing.started_at_ms
    const to = Math.max(from, timing.completed_at_ms ?? output?.timing?.completed_at_ms ?? from)
    const base = { traceId, spanId: hash(16, trace.sessionId, turn.id, item.id), startTimeUnixNano: nano(from), endTimeUnixNano: nano(to) }
    if (item.type === 'message' && item.role === 'assistant') {
      spans.push({ ...base, parentSpanId: parentOf(item.subagent_id, from, to), name: `chat ${trace.model}`, kind: 3, status: {},
        attributes: attributes({
          'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': trace.provider, 'gen_ai.request.model': trace.model,
          'gen_ai.usage.input_tokens': item.usage?.input_tokens, 'gen_ai.usage.output_tokens': item.usage?.output_tokens, 'gen_ai.usage.cache_read.input_tokens': item.usage?.input_tokens_details.cached_tokens,
          'gen_ai.response.time_to_first_chunk': timing.first_token_at_ms === undefined ? undefined : (timing.first_token_at_ms - from) / 1000,
          ...(withText ? { 'gen_ai.output.messages': messages('assistant', partsText(item.content as Array<{ type: string; text?: string }>)) } : {}),
        }) })
    } else if (item.type === 'function_call' || item.type === 'command_execution') {
      const wrong = item.status === 'failed' || output?.status === 'failed'
      const name = item.type === 'function_call' ? item.name : 'command'
      const [got, gave] = item.type === 'function_call' ? [item.arguments, output?.output] : [item.command, item.output]
      spans.push({ ...base, parentSpanId: parentOf(item.subagent_id, from, to), name: `execute_tool ${name}`, kind: 1, status: wrong ? { code: 2 } : {},
        attributes: attributes({
          'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name,
          ...(withText ? { 'gen_ai.tool.call.arguments': asText(got), 'gen_ai.tool.call.result': asText(gave ?? '') } : {}),
        }) })
    }
  }
  return spans
}

const body = (spans: Span[], version: string): string => JSON.stringify({
  resourceSpans: [{ resource: { attributes: attributes({ 'service.name': 'agentry-api', 'service.version': version }) }, scopeSpans: [{ scope: { name: 'agentry', version }, spans }] }],
})

export class Tracer {
  readonly #version: string
  readonly #fetch: typeof fetch
  readonly #warn: (message: string) => void
  #target: (TracingTarget & { withText: boolean }) | undefined
  #queue: Span[][] = []
  #sending: Promise<void> | undefined
  #quiet = false
  lastSentAt: number | null = null
  lastError: string | null = null

  constructor(options: { version: string; fetch?: typeof fetch; warn: (message: string) => void }) {
    this.#version = options.version
    this.#fetch = options.fetch ?? fetch
    this.#warn = options.warn
  }

  get on(): boolean {
    return this.#target !== undefined
  }

  /** Send to `target` from now on; undefined stops and drops what waits. */
  use(target: (TracingTarget & { withText: boolean }) | undefined): void {
    this.#target = target
    this.#queue = []
    this.#quiet = false
    this.lastError = null
  }

  /** Queue one finished turn. */
  add(trace: TurnTrace): void {
    if (this.#target === undefined || this.#queue.length >= WAITING) return
    this.#queue.push(spansOf(trace, this.#target.withText))
    this.#sending ??= this.#drain().finally(() => { this.#sending = undefined })
  }

  /** Resolves when nothing is waiting to be sent. */
  async settled(): Promise<void> {
    while (this.#sending !== undefined) await this.#sending
  }

  async #drain(): Promise<void> {
    while (this.#queue.length > 0 && this.#target !== undefined) {
      const target = this.#target
      const spans = this.#queue.splice(0, 20).flat()
      const answer = await this.send(target, spans)
      if (target !== this.#target) continue
      if (answer.ok) {
        this.lastSentAt = Math.floor(Date.now() / 1000)
        this.lastError = null
        this.#quiet = false
      } else {
        this.lastError = answer.error
        // Said once, until it works again.
        if (!this.#quiet) this.#warn(`agents-api: traces could not be sent: ${answer.error}`)
        this.#quiet = true
      }
    }
  }

  /** One test trace. */
  test(target: TracingTarget): Promise<{ ok: true; status: number; error: null } | { ok: false; status: number | null; error: string }> {
    const now = Date.now()
    return this.send(target, [{
      traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'), name: 'agentry test', kind: 1,
      startTimeUnixNano: nano(now - 1), endTimeUnixNano: nano(now), attributes: [], status: {},
    }])
  }

  async send(target: TracingTarget, spans: Span[]): Promise<{ ok: true; status: number; error: null } | { ok: false; status: number | null; error: string }> {
    try {
      // A redirect is not followed: it could carry the key to another place.
      const answer = await this.#fetch(target.url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { ...target.headers, 'Content-Type': 'application/json' }, body: body(spans, this.#version) })
      await answer.body?.cancel()
      if (answer.ok) return { ok: true, status: answer.status, error: null }
      const why = answer.status === 401 || answer.status === 403 ? 'the key was not accepted' : answer.status === 404 ? 'nothing receives traces at this address' : 'the address refused the trace'
      return { ok: false, status: answer.status, error: `${why} (${String(answer.status)})` }
    } catch (error: unknown) {
      const timeout = error instanceof Error && error.name === 'TimeoutError'
      const code = (error as { cause?: { code?: string } }).cause?.code
      return { ok: false, status: null, error: timeout ? 'no answer within 10 seconds' : `the address could not be reached${code === undefined ? '' : ` (${code})`}` }
    }
  }
}
