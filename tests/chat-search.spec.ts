/** `GET /agents/search`: titles first, then messages; only the caller's own chats. */
import { describe, expect, it } from 'vitest'
import { ChatSearch, wordsOf } from '../src/history/search.ts'
import { ownerId } from '../src/auth/authenticator.ts'

const ME = ownerId('me')
const chat = (id: string, ownerId: string, title: string, metadata = {}) => ({ id, dshSessionId: id, ownerId, projectId: null, updatedAt: new Date(5000), body: { metadata: { title, ...metadata } } })
const ROWS = [chat('a', 'me', 'Papaya plans'), chat('b', 'me', 'Trip'), chat('c', 'me', 'bot', { bot_id: 'b1', room_id: 'r1' }), chat('d', 'you', 'Papaya secrets')]
const SAID: Record<string, string> = { a: 'buy a papaya', b: 'the papaya was ripe and very sweet', c: 'sweet dreams, papaya', d: 'my papaya' }

const DID: Record<string, string> = { b: 'bash {"command":"python3 papaya.py\\n"}' }

/** DSH's rule: every term, as a part of a word too, in one text of one of the chats named. */
const index = {
  asked: [] as { query: string; fields: readonly string[] }[],
  making: 0,
  async *stream(request: { query: string; includeSessionIds: readonly string[]; fields: readonly string[] }) {
    this.asked.push(request)
    if (this.making > 0) { this.making--; yield { type: 'done', hasMore: false, complete: false, progress: { state: 'indexing' } }; return }
    const terms = [...request.query.matchAll(/"([^"]+)"/gu)].map(match => match[1]!)
    const has = (text: string | undefined) => text !== undefined && terms.every(term => text.toLowerCase().includes(term))
    const items = request.includeSessionIds.flatMap(id => has(SAID[id]) ? [{ sessionId: id, match: { field: 'prompt', time: 9000, snippet: SAID[id] } }]
      : request.fields.includes('tool-call') && has(DID[id]) ? [{ sessionId: id, match: { field: 'tool-call', time: 9000, snippet: DID[id] } }] : [])
    yield { type: 'matches', items }
    yield { type: 'done', hasMore: false, complete: true }
  },
}
const search = new ChatSearch({
  index: () => index as never, roomTitles: async () => new Map([['r1', 'Dreams with Wren']]),
  store: () => ({ sessions: { list: async ({ owner }: { owner: string }) => ({ data: ROWS.filter(row => row.ownerId === owner), nextCursor: null }) } }) as never,
})

describe('search in all chats', () => {
  it('gives titles first, then messages, and never a chat of somebody else', async () => {
    const found = await search.find(ME, 'papaya', 20)
    expect(found.map(hit => [hit.session_id, hit.in])).toEqual([['a', 'title'], ['b', 'user'], ['c', 'user']])
    expect(found[2]).toMatchObject({ title: 'Dreams with Wren', room_id: 'r1', bot_id: 'b1', snippet: 'sweet dreams, papaya', at: 9 })
  })

  it('finds words that are not written together', async () => {
    expect((await search.find(ME, 'sweet papaya', 20)).map(hit => hit.session_id)).toEqual(['b', 'c'])
  })

  it('stops at the limit, and takes signs for no words', async () => {
    expect(await search.find(ME, 'papaya', 2)).toHaveLength(2)
    expect(await search.find(ME, '"*" -', 5)).toEqual([])
    expect(wordsOf('Café,  "OR else" (café) search.ts')).toEqual(['café', 'or else', 'search.ts'])
  })

  it('finds parts of words, and words in quotes only together', async () => {
    expect((await search.find(ME, 'apay swe', 20)).map(hit => hit.session_id)).toEqual(['b', 'c'])
    expect((await search.find(ME, '"sweet dreams"', 20)).map(hit => hit.session_id)).toEqual(['c'])
    expect(await search.find(ME, '"dreams sweet"', 20)).toEqual([])
  })

  it('looks in what the agent did only when asked', async () => {
    expect(await search.find(ME, 'papaya.py', 20)).toEqual([])
    expect(await search.find(ME, 'papaya.py', 20, true)).toMatchObject([{ session_id: 'b', in: 'step', snippet: 'bash command: python3 papaya.py' }])
  })

  it('waits for an index that is being made', async () => {
    const fresh = new ChatSearch({ index: () => index as never, roomTitles: async () => new Map(), store: () => ({ sessions: { list: async () => ({ data: ROWS.slice(1, 2), nextCursor: null }) } }) as never })
    index.making = 2
    expect(await fresh.find(ME, 'ripe', 20)).toHaveLength(1)
  })
})
