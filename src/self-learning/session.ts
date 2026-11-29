/**
 * Native DSH turn hook for the self-learning plugin.
 *
 * One `session/event` listener tracks tool iterations and, when a user turn
 * ends successfully, hands a bounded transcript to the provided service. No
 * `@agentry/api` service is involved: the principal is either the optional
 * `learningIdentity` service or the local profile from plugin config.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ResolvedConfig } from './config.ts'
import {
  SELF_LEARNING_API_HOST,
  type AgentLearningTarget,
  type LearningAgents,
  type LearningIdentity,
  type LearningPrincipal,
  type SelfLearningApiHost,
  type SelfLearningService,
  type TranscriptSlice,
  type TurnCompleteInput,
} from './contract.ts'
import { principalRoot, type LearningStore } from './store.ts'

type Message = {
  role?: unknown
  content?: unknown
  source?: { kind?: unknown; provider?: unknown; model?: unknown; name?: unknown } | undefined
}

/** Reuse the store's validator so an identity result can never become an unsafe path. */
function validPrincipal(value: unknown): LearningPrincipal | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as Partial<LearningPrincipal>
  const principal: LearningPrincipal = { kind: candidate.kind as LearningPrincipal['kind'], id: candidate.id as string }
  try {
    principalRoot('.', principal)
  } catch {
    return undefined
  }
  return principal
}

function messageText(message: Message): string {
  const content = message.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: unknown): block is { type: string; text: string } => {
      const item = block as { type?: unknown; text?: unknown } | null
      return item !== null && typeof item === 'object' && item['type'] === 'text' && typeof item['text'] === 'string'
    })
    .map(block => block.text)
    .join('\n')
    .trim()
}

/** Longest argument text kept per tool call in the reviewer's transcript. */
const TOOL_CALL_ARGS_MAX = 300

/**
 * The reviewer's view of a message: its text plus the tool calls an assistant
 * made, so a procedure's commands are visible, not only their results. The
 * reviewer redacts credentials from every leaf before sending.
 */
function transcriptText(message: Message): string {
  const parts: string[] = []
  const text = messageText(message)
  if (text !== '') parts.push(text)
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    for (const block of message.content as unknown[]) {
      const item = block as { type?: unknown; name?: unknown; arguments?: unknown } | null
      if (item === null || typeof item !== 'object' || item.type !== 'tool-call' || typeof item.name !== 'string') continue
      const raw = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
      const args = raw.length > TOOL_CALL_ARGS_MAX ? `${raw.slice(0, TOOL_CALL_ARGS_MAX)}...` : raw
      parts.push(`(tool call) ${item.name} ${args}`)
    }
  }
  return parts.join('\n').trim()
}

function transcriptRole(message: Message): TranscriptSlice['role'] | undefined {
  const role = message.role
  return role === 'user' || role === 'assistant' || role === 'tool' ? role : undefined
}

function triggerFor(header: unknown): TurnCompleteInput['trigger'] {
  const origin = (header as { origin?: unknown } | undefined)?.origin
  if (origin === 'scheduled') return 'scheduled'
  if (origin === 'delegated') return 'delegated'
  return 'user'
}

function describes(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type ServiceReflection = { _getImpl?: (name: string, strict?: boolean) => unknown }

/**
 * Ask Cordis's reflection layer whether a service is provided, without
 * resolving it or requiring an active provider fiber. `undefined` means the
 * context has no safe presence check, not that the service is absent.
 */
function isServiceProvided(ctx: Context, name: string): boolean | undefined {
  try {
    const reflect = (ctx as unknown as { reflect?: ServiceReflection }).reflect
    if (typeof reflect?._getImpl === 'function') return reflect._getImpl(name, false) !== undefined
  } catch {
    // Fall through to the non-strict lookup below.
  }
  const get = (ctx as { get?: (name: string, strict?: boolean) => unknown }).get
  if (typeof get !== 'function') return undefined
  try {
    const value = get.call(ctx, name, false)
    return value !== undefined && value !== null
  } catch {
    return undefined
  }
}

/** Read a marker's value without resolving an injected service or throwing on absence. */
function serviceValue(ctx: Context, name: string): unknown {
  try {
    const reflect = (ctx as unknown as { reflect?: ServiceReflection }).reflect
    if (typeof reflect?._getImpl === 'function') {
      const impl = reflect._getImpl(name, false)
      if (impl === undefined) return undefined
      const candidate = impl as { value?: unknown }
      return 'value' in candidate ? candidate.value : impl
    }
  } catch {
    // Fall through to the non-strict lookup below.
  }
  try {
    const get = (ctx as { get?: (name: string, strict?: boolean) => unknown }).get
    return typeof get === 'function' ? get.call(ctx, name, false) : undefined
  } catch {
    return undefined
  }
}

/** True only for the marker the API publishes; a plain DSH profile has none. */
export function isApiHost(ctx: Context): boolean {
  if (isServiceProvided(ctx, SELF_LEARNING_API_HOST) !== true) return false
  const value = serviceValue(ctx, SELF_LEARNING_API_HOST)
  if (value === null || typeof value !== 'object') return false
  const marker = value as Partial<SelfLearningApiHost>
  return marker.version === 1 && marker.requiresAdapter === true
}

/** `provider/model` for a bare model name, using the profile's default model's provider; unchanged when there is none. */
function withDefaultProvider(ctx: Context, model: string): string {
  try {
    const selection = (ctx as unknown as { agentDefaultModel?: { currentSelection?: () => { provider?: unknown } } }).agentDefaultModel?.currentSelection?.()
    return typeof selection?.provider === 'string' && selection.provider !== '' ? `${selection.provider}/${model}` : model
  } catch {
    return model
  }
}

function warn(ctx: Context, message: string): void {
  const logger = (ctx as unknown as { logger?: { warn?: (message: string) => void } }).logger
  logger?.warn?.(message)
}

/** Register the plugin's only DSH event listener. The returned disposer unregisters it. */
export function registerTurnHook(
  ctx: Context,
  service: SelfLearningService,
  config: ResolvedConfig,
  storeOrGetter: LearningStore | (() => LearningStore),
): () => void {
  const store = (): LearningStore => (typeof storeOrGetter === 'function' ? storeOrGetter() : storeOrGetter)
  const defaultPrincipal: LearningPrincipal = { kind: 'profile', id: config.profileId }
  const toolIterations = new Map<string, number>()

  /** Audit failures are logged but never rejected into DSH's event dispatch. */
  async function audit(principal: LearningPrincipal, action: string, detail: unknown): Promise<void> {
    try {
      await store().appendAudit(principal, { action, at: new Date().toISOString(), detail })
    } catch {
      // The hook is off the critical path; a broken audit file cannot break a turn.
    }
  }

  /**
   * The static profile is for standalone DSH only. In an API host an owner
   * cannot be known until both adapter services are present, so fail before
   * any store, sink or audit write can create a shared profile directory.
   */
  function missingAdapter(ctx: Context): boolean {
    if (!isApiHost(ctx)) return false
    const identity = isServiceProvided(ctx, 'learningIdentity')
    const sink = isServiceProvided(ctx, 'learningSkillSink')
    const agents = isServiceProvided(ctx, 'learningAgents')
    const notes = isServiceProvided(ctx, 'learningNoteSink')
    if (identity === true && sink === true && agents === true && notes === true) return false
    warn(ctx, 'self-learning: API host detected without owner identity, agent lookup and sinks; skipped turn (no profile fallback)')
    return true
  }

  /** Prefer the logger over the profile audit once an API host is detected. */
  async function auditFallback(action: string, detail: unknown): Promise<void> {
    if (isApiHost(ctx)) {
      const rendered = typeof detail === 'object' && detail !== null ? JSON.stringify(detail) : String(detail)
      warn(ctx, `self-learning: ${action}: ${rendered}`)
      return
    }
    await audit(defaultPrincipal, action, detail)
  }

  /**
   * When a host provides `learningAgents` (the API does), a turn is reviewed only when its
   * session belongs to a saved agent that learns; otherwise it is skipped quietly: no reviewer
   * call, no counters. A plain DSH profile has no such lookup and reviews every turn as before.
   */
  async function resolveTarget(session: Session): Promise<{ skip: boolean; target?: AgentLearningTarget }> {
    if (isServiceProvided(ctx, 'learningAgents') !== true) {
      // Standalone DSH: one profile, learning enabled by plugin config, writes direct unless review is on.
      return { skip: false, target: { agentId: config.profileId, memory: true, autoApprove: config.review !== true } }
    }
    const provided = await (ctx.get as (name: string, strict?: boolean) => unknown)('learningAgents', false)
    const agents = (await provided) as LearningAgents | undefined
    const target = await agents?.targetFor(session)
    return target === undefined ? { skip: true } : { skip: false, target }
  }

  async function resolvePrincipal(session: Session): Promise<LearningPrincipal> {
    // An unregistered service can make `ctx.get` throw, so decide absence first.
    if (isServiceProvided(ctx, 'learningIdentity') === false) return defaultPrincipal
    // Non-strict lookup: a present service must fail loudly, not be treated as absent.
    const provided = await (ctx.get as (name: string, strict?: boolean) => unknown)('learningIdentity', false)
    if (provided === undefined || provided === null) return defaultPrincipal
    const identity = provided as LearningIdentity | Promise<LearningIdentity>
    const resolved = await identity
    if (resolved === undefined || resolved === null) return defaultPrincipal
    const principal = validPrincipal(await resolved.principalFor(session))
    if (principal === undefined) throw new Error('self-learning: learningIdentity returned an invalid principal')
    return principal
  }

  /** Prefer the session's own surface; query DSH's session store once if it has none. */
  function transcriptSource(session: Session): { messages: readonly Message[]; from: 'session' | 'sessions' | 'none' } {
    const direct = deriveMessages(session)
    if (direct !== undefined) return { messages: direct, from: 'session' }
    try {
      const host = ctx as unknown as { sessions?: unknown }
      const sessions = host.sessions ?? (ctx.get as (name: string) => unknown)('sessions')
      const id = (session as { id?: unknown } | undefined)?.id
      const found = id === undefined ? undefined : (sessions as { get?: (key: unknown) => unknown } | undefined)?.get?.(id)
      const queried = deriveMessages(found)
      if (queried !== undefined) return { messages: queried, from: 'sessions' }
    } catch {
      // No usable session surface: the turn still runs with an empty slice.
    }
    return { messages: [], from: 'none' }
  }

  function buildInput(
    principal: LearningPrincipal,
    sessionId: string,
    event: SessionEvent,
    messages: readonly Message[],
    iterations: number,
    header: unknown,
  ): TurnCompleteInput {
    const ceiling = Math.max(1, config.limits.maxReviewInputChars)
    const skillNames = new Set<string>()
    const skillLoads: Record<string, number> = {}
    let finalText = ''
    let model = config.model ?? ''

    for (const message of messages) {
      const source = message.source
      if (source?.kind === 'skill-invocation' && typeof source.name === 'string') {
        skillNames.add(source.name)
        skillLoads[source.name] = (skillLoads[source.name] ?? 0) + 1
      }
      // The model loads a skill by calling DSH's `skill` tool with its name.
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        for (const block of message.content as unknown[]) {
          const call = block as { type?: unknown; name?: unknown; arguments?: unknown } | null
          if (call === null || typeof call !== 'object' || call.type !== 'tool-call' || call.name !== 'skill') continue
          try {
            const args = (typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments) as { name?: unknown } | null
            if (typeof args?.name === 'string' && args.name !== '') skillLoads[args.name] = (skillLoads[args.name] ?? 0) + 1
          } catch {
            // An unreadable call is not a load.
          }
        }
      }
      if (message.role !== 'assistant') continue
      const text = messageText(message)
      if (text !== '') finalText = text
      if (typeof source?.model === 'string' && source.model !== '') {
        // The reviewer call needs the provider as well: a bare model name has no adapter to run on.
        model = !source.model.includes('/') && typeof source.provider === 'string' && source.provider !== '' ? `${source.provider}/${source.model}` : source.model
      }
    }

    // Keep the most recent messages when the transcript has to be clipped.
    const transcript: TranscriptSlice[] = []
    let used = 0
    for (let index = messages.length - 1; index >= 0 && used < ceiling; index -= 1) {
      const message = messages[index] as Message
      const role = transcriptRole(message)
      if (role === undefined) continue
      const text = transcriptText(message)
      if (text === '') continue
      const remaining = ceiling - used
      const clipped = text.length > remaining ? text.slice(text.length - remaining) : text
      transcript.push({ role, text: clipped })
      used += clipped.length
    }
    transcript.reverse()

    if (model !== '' && !model.includes('/')) model = withDefaultProvider(ctx, model)
    const turn = (event.data as { turn?: unknown } | undefined)?.turn
    return {
      principal,
      sessionId,
      finalText: finalText.length > ceiling ? finalText.slice(finalText.length - ceiling) : finalText,
      transcript,
      userTurn: typeof turn === 'number' ? turn : 0,
      toolIterations: iterations,
      loadedSkillNames: [...skillNames],
      skillLoads,
      model,
      trigger: triggerFor(header),
    }
  }

  async function complete(session: Session, event: SessionEvent, iterations: number, header: unknown): Promise<void> {
    const sessionId = String((session as { id?: unknown } | undefined)?.id ?? '')

    let principal: LearningPrincipal
    try {
      principal = await resolvePrincipal(session)
    } catch (error) {
      // Audit only: a local profile is the log location in standalone DSH; an
      // API host logs instead of creating the shared profile directory.
      await auditFallback('identity-error', { message: describes(error), sessionId })
      return
    }

    let target: AgentLearningTarget | undefined
    try {
      const resolved = await resolveTarget(session)
      if (resolved.skip) return
      target = resolved.target
    } catch (error) {
      await auditFallback('agent-lookup-error', { message: describes(error), sessionId })
      return
    }

    const { messages, from } = transcriptSource(session)
    if (from === 'none') {
      await audit(principal, 'transcript-unavailable', {
        sessionId,
        concern: 'no transcript surface on the session or the DSH sessions store',
      })
    }

    try {
      const input = buildInput(principal, sessionId, event, messages, iterations, header)
      await service.onTurnComplete(target === undefined ? input : { ...input, agent: target })
    } catch (error) {
      await audit(principal, 'turn-error', { message: describes(error), sessionId })
    }
  }

  const handler = (session: Session, event: SessionEvent): void => {
    try {
      const sessionId = String((session as { id?: unknown } | undefined)?.id ?? '')

      if (event.type === 'turn/start') {
        toolIterations.set(sessionId, 0)
        return
      }
      if (event.type === 'tool/call') {
        toolIterations.set(sessionId, (toolIterations.get(sessionId) ?? 0) + 1)
        return
      }
      if (event.type !== 'turn/end') return

      const iterations = toolIterations.get(sessionId) ?? 0
      toolIterations.delete(sessionId)
      if ((event.data as { reason?: { kind?: unknown } } | undefined)?.reason?.kind !== 'completed') return

      // An API host without both adapter services has no owner identity. Stop
      // here, before any store, sink or audit write can create a shared profile.
      if (missingAdapter(ctx)) return

      // Read the header here: a throwing getter is a handler failure, not a turn to review.
      const header = (session as { header?: unknown } | undefined)?.header
      if ((header as { origin?: unknown } | undefined)?.origin === 'subagent') return

      void complete(session, event, iterations, header).catch((error: unknown) => {
        void auditFallback('hook-error', { message: describes(error), sessionId })
      })
    } catch (error) {
      void auditFallback('hook-error', { message: describes(error) })
    }
  }

  const dispose = ctx.on('session/event', handler)
  return typeof dispose === 'function' ? dispose : () => {}
}

function deriveMessages(value: unknown): readonly Message[] | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as { deriveMessages?: unknown }
  if (typeof candidate.deriveMessages !== 'function') return undefined
  try {
    const messages = (candidate.deriveMessages as () => unknown).call(candidate)
    return Array.isArray(messages) ? messages as readonly Message[] : undefined
  } catch {
    return undefined
  }
}
