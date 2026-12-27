/**
 * Search in the messages of all chats of one owner: `GET /agents/search`. The index is DSH's own (`ctx.sessionSearch`,
 * `dsh-session-search-sqlite`): it finds parts of words, keeps itself up to date and skips a stored chat it cannot read.
 * It knows no owners, so every search names the chats it may look in. DSH wants all words in one message; chats that have
 * them in several messages are found here, word by word.
 */
import type { SessionSearchField, SessionSearchService, SessionSearchSessionHit } from '@deepseek-ai/dsh-session-search'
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
  /** Where the words were found: in the chat's title, in what the person or the agent wrote, or in a step (a tool call). */
  in: 'title' | 'user' | 'assistant' | 'step'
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
const MESSAGES: readonly SessionSearchField[] = ['prompt', 'response']
/** How long a search waits for an index that is still being made, as after an update; then it answers from what is there. */
const FIRST_WAIT_MS = 5_000

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
/** @returns the words of a query, each once: `"several words"` count as one, signs around a word do not count. */
export function wordsOf(query: string): string[] {
  const words = [...query.matchAll(/"([^"]*)"|(\S+)/gu)].map(match => (match[1] ?? match[2] ?? '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}\p{M}]+$/gu, '').replace(/\s+/gu, ' ').toLowerCase())
  return [...new Set(words.filter(word => word !== ''))].slice(0, SEARCH_LIMITS.words)
}
const quoted = (word: string): string => `"${word.replaceAll('"', ' ')}"`

/** A tool call as the index has it, its name and JSON arguments, without the signs of JSON. */
export const stepText = (snippet: string): string => snippet.replace(/\\[nrt]/gu, ' ').replace(/\\(.)/gu, '$1').replace(/[{}"]+/gu, ' ').replace(/\s+([:,])/gu, '$1').replace(/\s+/gu, ' ').trim()

export interface ChatSearchDeps {
  /** Read at each search; it throws when this host has no index. */
  index: () => Pick<SessionSearchService, 'stream'>
  store: () => Pick<Store, 'sessions'>
  /** Titles of bot chats, by room id. */
  roomTitles: (owner: OwnerId) => Promise<ReadonlyMap<string, string>>
}

export class ChatSearch {
  readonly #deps: ChatSearchDeps
  /** Whether the index was complete once; after that a search never waits. */
  #made = false
  constructor(deps: ChatSearchDeps) { this.#deps = deps }

  /** @returns the chats with the words in their title first, then those with them in a message, best first; `steps` also looks in tool calls. */
  async find(owner: OwnerId, text: string, limit: number, steps = false): Promise<FoundChat[]> {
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
      if (words.every(word => title.includes(fold(word)))) found.set(row.id, { object: 'search.result', session_id: row.id, ...about, in: 'title', snippet: null, at: Math.floor(row.updatedAt.getTime() / 1000) })
      if (found.size === limit) return [...found.values()]
    }
    for (const hit of await this.#hits([...chats.keys()], words, steps ? [...MESSAGES, 'tool-call'] : MESSAGES)) {
      if (found.size === limit) break
      const row = chats.get(hit.sessionId)
      if (row === undefined || found.has(row.id)) continue
      const { match } = hit
      found.set(row.id, {
        object: 'search.result', session_id: row.id, ...describe(row), in: match.field === 'prompt' ? 'user' : match.field === 'tool-call' ? 'step' : 'assistant',
        snippet: match.field === 'tool-call' ? stepText(match.snippet) : match.snippet, at: Math.floor(match.time / 1000),
      })
    }
    return [...found.values()]
  }

  /** Messages with all words first, then chats that have each of them somewhere. */
  async #hits(ids: string[], words: string[], fields: readonly SessionSearchField[]): Promise<SessionSearchSessionHit[]> {
    const search = (query: string): Promise<SessionSearchSessionHit[]> => this.#search({ query, limit: PAGE, includeSessionIds: ids as never, fields })
    const together = await search(words.map(quoted).join(' '))
    if (words.length === 1) return together
    const each: SessionSearchSessionHit[][] = []
    for (const word of words) {
      each.push(await search(quoted(word)))
      if (each.at(-1)!.length === 0) return together
    }
    const everywhere = each.slice(1).map(hits => new Set<string>(hits.map(hit => hit.sessionId)))
    return [...together, ...each[0]!.filter(hit => everywhere.every(found => found.has(hit.sessionId)))]
  }

  async #search(query: Parameters<SessionSearchService['stream']>[0]): Promise<SessionSearchSessionHit[]> {
    const until = Date.now() + FIRST_WAIT_MS
    for (let continuation = false; ; continuation = true) {
      const items: SessionSearchSessionHit[] = []
      let isMaking = false
      for await (const frame of this.#deps.index().stream(query, { continuation })) {
        if (frame.type === 'matches') { items.push(...frame.items); continue }
        isMaking = !frame.complete && frame.progress?.state === 'indexing'
        break
      }
      if (!isMaking || Date.now() >= until) this.#made = true
      if (this.#made) return items
      await new Promise(resolve => setTimeout(resolve, 50))
    }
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

/** `GET /agents/search?q=&limit=&steps=`. */
export function searchRoute(search: () => ChatSearch, logger: () => { warn(message: string): void }): Route {
  return {
    method: 'GET', pattern: '/agents/search',
    handler: async (_req, res, url, _params, p) => {
      const q = (url.searchParams.get('q') ?? '').trim()
      if (q === '' || q.length > SEARCH_LIMITS.query) return writeRequestError(res, new AgentsApiRequestError(`"q" must have 1 to ${String(SEARCH_LIMITS.query)} characters`, 400, 'invalid_value'))
      const limit = Number(url.searchParams.get('limit') ?? 20)
      let data: FoundChat[]
      try {
        data = await search().find(p.owner, q, Number.isInteger(limit) ? Math.min(Math.max(limit, 1), SEARCH_LIMITS.results) : 20, url.searchParams.get('steps') === 'true')
      } catch (error) {
        logger().warn(`search: ${error instanceof Error ? error.message : String(error)}`)
        return writeRequestError(res, new AgentsApiRequestError('Search does not work right now; the reason is in the API\'s log', 503, 'search_unavailable'))
      }
      json(res, 200, { object: 'list', data })
    },
  }
}
