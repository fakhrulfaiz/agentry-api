/**
 * Search in the messages of all chats of one owner: `GET /agents/search`. The index is DSH's own
 * (`dsh-session-query-sqlite`, through `search-index.ts`): it opens with the first search and reads only chats that
 * changed since. DSH matches whole words written together, so several words are also looked up one by one here.
 */
import type { SessionQueryEngine, SessionSearchHit } from '@deepseek-ai/dsh-session-query'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import type { Route } from '../gateway/types.ts'
import { json, writeRequestError } from '../http.ts'
import { isBotCardChat } from '../kanban/card-chat.ts'
import type { SessionIndexRow, Store } from '../store/store.ts'

export interface FoundChat {
  object: 'search.result'
  session_id: string
  title: string
  /** Where the words were found: in the chat's title, or in what the person or the agent wrote. */
  in: 'title' | 'user' | 'assistant'
  snippet: string | null
  /** Unix seconds: of the message, or the chat's last activity for a title. */
  at: number
  /** The bot chat it belongs to, when it is one. */
  bot_id: string | null
  room_id: string | null
  project_id: string | null
}

export const SEARCH_LIMITS = { query: 200, words: 5, results: 50 } as const
/** The most one search in the index gives; more hits than this are older or weaker. */
const PAGE = 100
const MESSAGES = ['user/message', 'assistant/message'] as const

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
/** @returns the words of a query, without signs, each once. */
export function wordsOf(query: string): string[] {
  return [...new Set(fold(query).match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, SEARCH_LIMITS.words)
}

export interface ChatSearchDeps {
  query: () => Promise<Pick<SessionQueryEngine, 'searchSessions'>>
  store: () => Pick<Store, 'sessions'>
  /** Titles of bot chats, by room id. */
  roomTitles: (owner: OwnerId) => Promise<ReadonlyMap<string, string>>
}

export class ChatSearch {
  readonly #deps: ChatSearchDeps
  constructor(deps: ChatSearchDeps) { this.#deps = deps }

  /** @returns the chats with the words in their title first, then those with them in a message, best first. */
  async find(owner: OwnerId, text: string, limit: number): Promise<FoundChat[]> {
    const words = wordsOf(text)
    if (words.length === 0) return []
    const chats = await this.#chats(owner)
    if (chats.size === 0) return []
    const titles = await this.#deps.roomTitles(owner)
    const describe = (row: SessionIndexRow): Pick<FoundChat, 'title' | 'bot_id' | 'room_id' | 'project_id'> => {
      const metadata = row.body?.metadata ?? {}
      const room = metadata['room_id'] ?? null
      return { title: (room === null ? undefined : titles.get(room)) ?? metadata['title'] ?? '', bot_id: metadata['bot_id'] ?? null, room_id: room, project_id: row.projectId ?? null }
    }
    const found = new Map<string, FoundChat>()
    for (const row of chats.values()) {
      const about = describe(row)
      const title = fold(about.title)
      if (words.every(word => title.includes(word))) found.set(row.id, { object: 'search.result', session_id: row.id, ...about, in: 'title', snippet: null, at: Math.floor(row.updatedAt.getTime() / 1000) })
      if (found.size === limit) return [...found.values()]
    }
    for (const hit of await this.#hits([...chats.keys()], text, words)) {
      if (found.size === limit) break
      const row = chats.get(hit.header.id)
      if (row === undefined || found.has(row.id)) continue
      const { bestMatch } = hit
      found.set(row.id, {
        object: 'search.result', session_id: row.id, ...describe(row), in: bestMatch.type === 'user/message' ? 'user' : 'assistant',
        snippet: bestMatch.snippet.replace(/\s+/gu, ' ').trim(), at: Math.floor(bestMatch.time / 1000),
      })
    }
    return [...found.values()]
  }

  /** The words together as typed first, then chats that have each of them somewhere. */
  async #hits(ids: string[], text: string, words: string[]): Promise<SessionSearchHit[]> {
    const search = async (query: string): Promise<readonly SessionSearchHit[]> => (await (await this.#deps.query()).searchSessions({
      query, limit: PAGE, sessionFilters: [{ kind: 'id', values: ids as never }], eventFilters: [{ kind: 'type', values: MESSAGES }],
    })).items
    const together = await search(text)
    if (words.length === 1) return [...together]
    const each: (readonly SessionSearchHit[])[] = []
    for (const word of words) {
      each.push(await search(word))
      if (each.at(-1)!.length === 0) return [...together]
    }
    const everywhere = each.slice(1).map(hits => new Set<string>(hits.map(hit => hit.header.id)))
    return [...together, ...each[0]!.filter(hit => everywhere.every(ids => ids.has(hit.header.id)))]
  }

  async #chats(owner: OwnerId): Promise<Map<string, SessionIndexRow>> {
    const chats = new Map<string, SessionIndexRow>()
    let cursor: string | null = null
    do {
      const page: { data: SessionIndexRow[]; nextCursor: string | null } = await this.#deps.store().sessions.list({ owner, limit: 500, ...(cursor === null ? {} : { cursor }) })
      for (const row of page.data) if (!isBotCardChat(row.body?.metadata)) chats.set(row.dshSessionId, row)
      cursor = page.nextCursor
    } while (cursor !== null)
    return chats
  }
}

/** `GET /agents/search?q=&limit=`. */
export function searchRoute(search: () => ChatSearch, logger: () => { warn(message: string): void }): Route {
  return {
    method: 'GET', pattern: '/agents/search',
    handler: async (_req, res, url, _params, p) => {
      const q = (url.searchParams.get('q') ?? '').trim()
      if (q === '' || q.length > SEARCH_LIMITS.query) return writeRequestError(res, new AgentsApiRequestError(`"q" must have 1 to ${String(SEARCH_LIMITS.query)} characters`, 400, 'invalid_value'))
      const limit = Number(url.searchParams.get('limit') ?? 20)
      let data: FoundChat[]
      try {
        data = await search().find(p.owner, q, Number.isInteger(limit) ? Math.min(Math.max(limit, 1), SEARCH_LIMITS.results) : 20)
      } catch (error) {
        logger().warn(`search: ${error instanceof Error ? error.message : String(error)}`)
        return writeRequestError(res, new AgentsApiRequestError('Search does not work right now; the reason is in the API\'s log', 503, 'search_unavailable'))
      }
      json(res, 200, { object: 'list', data })
    },
  }
}
