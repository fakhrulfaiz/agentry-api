/**
 * `SessionSearchSource` for a plain DSH profile: DSH's own full-text session query service
 * (`ctx.sessionQuery`, keyword search, no vectors). It is used directly instead of mounting
 * `@deepseek-ai/dsh-tool-session-query`, whose tools are scoped to a workspace and have their own
 * shapes and names; one plugin tool keeps the same modes and caps as the Agentry backend.
 * The service is duck-typed so the plugin imports no DSH session package.
 */

import type { RecallMessage, RecallScope, SessionSearchSource } from './recall.ts'

interface SessionQueryLike {
  searchSessions(request: { query: string; limit?: number }): Promise<{ items: readonly {
    header: { id?: unknown; title?: unknown }
    bestMatch: { seq: number; snippet: string; time: number }
  }[] }>
  searchEvents(request: { sessionId: string; query: string; limit?: number }): Promise<{ items: readonly { seq: number; snippet: string }[] }>
  readSurface(sessionId: string): Promise<{ session?: { title?: unknown }; events: readonly unknown[] }>
}

interface SurfaceMessage {
  index: number
  seq: number | undefined
  role: string
  text: string
}

function blocksText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text' ? String((block as { text?: unknown }).text ?? '') : ''))
    .filter(text => text !== '')
    .join('\n')
}

/** User and assistant text from a surface; other events are skipped. */
function surfaceMessages(events: readonly unknown[]): SurfaceMessage[] {
  const found: SurfaceMessage[] = []
  events.forEach((event, index) => {
    const data = (event as { data?: { message?: unknown } } | null)?.data
    const message = (data?.message ?? (event as { message?: unknown } | null)?.message) as { role?: unknown; content?: unknown } | undefined
    const role = message?.role
    if (role !== 'user' && role !== 'assistant') return
    const text = blocksText(message?.content).trim()
    if (text === '') return
    const seq = (event as { seq?: unknown } | null)?.seq
    found.push({ index, seq: typeof seq === 'number' ? seq : undefined, role, text })
  })
  return found
}

function service(ctx: unknown): SessionQueryLike | undefined {
  const candidate = (ctx as { sessionQuery?: unknown }).sessionQuery
  return candidate !== null && typeof candidate === 'object' && typeof (candidate as SessionQueryLike).searchSessions === 'function'
    ? candidate as SessionQueryLike
    : undefined
}

const titleOf = (value: unknown, fallback: string): string => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback)

export function createDshSessionSource(ctx: unknown): SessionSearchSource {
  const unavailable = (): never => { throw new Error('session search is unavailable in this profile') }
  const query = (): SessionQueryLike => service(ctx) ?? unavailable()
  const toMessage = (message: SurfaceMessage, ref: number): RecallMessage => ({ ref, role: message.role, text: message.text })

  return {
    async discover(scope: RecallScope, text, limit) {
      const page = await query().searchSessions({ query: text, limit: limit + 1 })
      const hits = []
      for (const item of page.items) {
        const sessionId = String(item.header.id ?? '')
        if (sessionId === '' || sessionId === scope.excludeSessionId) continue
        let messages: RecallMessage[] = [{ ref: item.bestMatch.seq, role: 'match', text: item.bestMatch.snippet }]
        try {
          const surface = surfaceMessages((await query().readSurface(sessionId)).events)
          const at = surface.findIndex(message => message.seq === item.bestMatch.seq)
          if (at >= 0) messages = surface.slice(Math.max(0, at - 1), at + 2).map(message => toMessage(message, message.index))
        } catch {
          // The snippet alone is still a useful hit.
        }
        hits.push({ sessionId, title: titleOf(item.header.title, sessionId), at: new Date(item.bestMatch.time).toISOString(), messages })
        if (hits.length >= limit) break
      }
      return hits
    },
    async within(scope, sessionId, text, limit) {
      if (sessionId === scope.excludeSessionId) return undefined
      try {
        const page = await query().searchEvents({ sessionId, query: text, limit })
        return page.items.map(item => ({ ref: item.seq, role: 'match', text: item.snippet }))
      } catch {
        return undefined
      }
    },
    async around(scope, sessionId, ref, radius) {
      if (sessionId === scope.excludeSessionId) return undefined
      try {
        const surface = surfaceMessages((await query().readSurface(sessionId)).events)
        const at = surface.findIndex(message => message.index >= ref)
        if (at < 0) return []
        return surface.slice(Math.max(0, at - radius), at + radius + 1).map(message => toMessage(message, message.index))
      } catch {
        return undefined
      }
    },
    async read(scope, sessionId, which, count) {
      if (sessionId === scope.excludeSessionId) return undefined
      try {
        const surface = await query().readSurface(sessionId)
        const all = surfaceMessages(surface.events)
        const slice = which === 'head' ? all.slice(0, count) : all.slice(-count)
        return { sessionId, title: titleOf(surface.session?.title, sessionId), at: '', total: all.length, messages: slice.map(message => toMessage(message, message.index)) }
      } catch {
        return undefined
      }
    },
  }
}
