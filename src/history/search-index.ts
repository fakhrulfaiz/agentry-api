/**
 * Agentry's own copy of DSH's search index (`dsh-session-query-sqlite`). DSH's index reads every stored chat before it
 * answers and gives up when one of them cannot be read, for example an old chat its format upgrade refuses, so one such
 * chat would end search in all others. This copy sees the stored chats through a view in which a chat that cannot be read
 * has no messages; it is read again when it changes.
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'

type Stored = Pick<SessionPersistence, 'list' | 'open'>
type Search = Pick<SessionQueryEngine, 'searchSessions'>

/** @returns the stored chats, those that cannot be read as chats without messages. */
export function readableChats(stored: Stored, warn: (message: string) => void): Stored {
  let listed = new Map<string, SessionPersistenceSnapshot>()
  const told = new Set<string>()
  return {
    list: async (options) => {
      const chats = await stored.list(options)
      listed = new Map(chats.map(chat => [chat.header.id, chat]))
      return chats
    },
    open: async (id, access, options) => {
      const empty = (error: unknown): Awaited<ReturnType<Stored['open']>> => {
        const chat = listed.get(id)
        if (options?.signal?.aborted || chat === undefined) throw error
        const key = `${id} ${chat.revision}`
        if (!told.has(key)) warn(`search leaves out chat ${id}: ${error instanceof Error ? error.message : String(error)}`)
        told.add(key)
        return { header: chat.header, inheritedEventCount: 0, read: async () => ({ events: [] }), close: async () => undefined } as never
      }
      let handle: Awaited<ReturnType<Stored['open']>>
      try {
        handle = await stored.open(id, access, options)
      } catch (error) {
        return empty(error)
      }
      try {
        const read = await handle.read(0, undefined, options)
        return { header: handle.header, inheritedEventCount: handle.inheritedEventCount, read: async () => read, close: () => handle.close() } as never
      } catch (error) {
        await handle.close().catch(() => undefined)
        return empty(error)
      }
    },
  }
}

/** How long after the start the index is brought up to date, so that nobody waits for it: the first time reads every chat. */
const PREPARE_AFTER_MS = 30_000

/** @returns the index, kept in `agentry/search.db` of DSH's home. */
export function searchIndex(ctx: Context): () => Promise<Search> {
  let index: Promise<Search> | undefined
  const open = (): Promise<Search> => index ??= (async () => {
    const path = (ctx.get('dshHomePath') as unknown as (...parts: string[]) => string)('agentry', 'search.db')
    const own = ctx.isolate('sessionPersistence').isolate('sessionQuery')
    own.provide('sessionPersistence', readableChats(ctx.sessionPersistence, message => ctx.logger.warn(message)) as SessionPersistence)
    // The class DSH's own profile runs, so there is nothing to import and no second version of it.
    const engine = (Object.getPrototypeOf(ctx.sessionQuery) as { constructor: Plugin }).constructor
    await own.plugin(engine, { path, openAt: 'first-search' })
    return own.get('sessionQuery') as Search
  })().catch((error: unknown) => { index = undefined; throw error })
  ctx.effect(() => {
    const timer = setTimeout(() => {
      open().then(search => search.searchSessions({ query: 'agentry', limit: 1 })).catch((error: unknown) => ctx.logger.warn(`search index: ${error instanceof Error ? error.message : String(error)}`))
    }, PREPARE_AFTER_MS)
    timer.unref()
    return () => clearTimeout(timer)
  }, 'agents-api: search index')
  return open
}
