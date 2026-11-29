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
import type {
  LearningIdentity,
  LearningPrincipal,
  SelfLearningService,
  TranscriptSlice,
  TurnCompleteInput,
} from './contract.ts'
import { principalRoot, type LearningStore } from './store.ts'

type Message = {
  role?: unknown
  content?: unknown
  source?: { kind?: unknown; model?: unknown; name?: unknown } | undefined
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
    if (typeof reflect?._getImpl !== 'function') return undefined
    return reflect._getImpl(name, false) !== undefined
  } catch {
    return undefined
  }
}

/** Register the plugin's only DSH event listener. The returned disposer unregisters it. */
export function registerTurnHook(
  ctx: Context,
  service: SelfLearningService,
  config: ResolvedConfig,
  store: LearningStore,
): () => void {
  const defaultPrincipal: LearningPrincipal = { kind: 'profile', id: config.profileId }
  const toolIterations = new Map<string, number>()

  /** Audit failures are logged but never rejected into DSH's event dispatch. */
  async function audit(principal: LearningPrincipal, action: string, detail: unknown): Promise<void> {
    try {
      await store.appendAudit(principal, { action, at: new Date().toISOString(), detail })
    } catch {
      // The hook is off the critical path; a broken audit file cannot break a turn.
    }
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
    let finalText = ''
    let model = config.model ?? ''

    for (const message of messages) {
      const source = message.source
      if (source?.kind === 'skill-invocation' && typeof source.name === 'string') skillNames.add(source.name)
      if (message.role !== 'assistant') continue
      const text = messageText(message)
      if (text !== '') finalText = text
      if (typeof source?.model === 'string' && source.model !== '') model = source.model
    }

    // Keep the most recent messages when the transcript has to be clipped.
    const transcript: TranscriptSlice[] = []
    let used = 0
    for (let index = messages.length - 1; index >= 0 && used < ceiling; index -= 1) {
      const message = messages[index] as Message
      const role = transcriptRole(message)
      if (role === undefined) continue
      const text = messageText(message)
      if (text === '') continue
      const remaining = ceiling - used
      const clipped = text.length > remaining ? text.slice(text.length - remaining) : text
      transcript.push({ role, text: clipped })
      used += clipped.length
    }
    transcript.reverse()

    const turn = (event.data as { turn?: unknown } | undefined)?.turn
    return {
      principal,
      sessionId,
      finalText: finalText.length > ceiling ? finalText.slice(finalText.length - ceiling) : finalText,
      transcript,
      userTurn: typeof turn === 'number' ? turn : 0,
      toolIterations: iterations,
      loadedSkillNames: [...skillNames],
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
      // Audit only: the local profile is the log location, never a fallback turn principal.
      await audit(defaultPrincipal, 'identity-error', { message: describes(error), sessionId })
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
      await service.onTurnComplete(buildInput(principal, sessionId, event, messages, iterations, header))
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

      // Read the header here: a throwing getter is a handler failure, not a turn to review.
      const header = (session as { header?: unknown } | undefined)?.header
      if ((header as { origin?: unknown } | undefined)?.origin === 'subagent') return

      void complete(session, event, iterations, header).catch((error: unknown) => {
        void audit(defaultPrincipal, 'hook-error', { message: describes(error), sessionId })
      })
    } catch (error) {
      void audit(defaultPrincipal, 'hook-error', { message: describes(error) })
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
