/** `GET /agents/search`: titles first, then messages; only the caller's own chats. */
import { describe, expect, it } from 'vitest'
import { ChatSearch, wordsOf } from '../src/history/search.ts'
import { readableChats } from '../src/history/search-index.ts'
import { ownerId } from '../src/auth/authenticator.ts'

const ME = ownerId('me')
const chat = (id: string, ownerId: string, title: string, metadata = {}) => ({ id, dshSessionId: id, ownerId, projectId: null, updatedAt: new Date(5000), body: { metadata: { title, ...metadata } } })
const ROWS = [chat('a', 'me', 'Papaya plans'), chat('b', 'me', 'Trip'), chat('c', 'me', 'bot', { bot_id: 'b1', room_id: 'r1' }), chat('d', 'you', 'Papaya secrets')]
const SAID: Record<string, string> = { a: 'buy a papaya', b: 'the papaya was ripe and very sweet', c: 'sweet dreams, papaya', d: 'my papaya' }

/** DSH's rule: the words together, whole, in one of the chats named. */
const query = {
  asked: [] as string[],
  async searchSessions(request: { query: string; sessionFilters?: readonly { kind: string; values?: readonly unknown[] }[] }) {
    this.asked.push(request.query)
    const ids = request.sessionFilters!.find(filter => filter.kind === 'id')!.values as string[]
    return { items: ids.filter(id => new RegExp(`\\b${request.query}\\b`, 'iu').test(SAID[id] ?? '')).map(id => ({ header: { id }, bestMatch: { type: 'user/message', time: 9000, snippet: SAID[id] } })) }
  },
}
const search = new ChatSearch({
  query: async () => query as never, roomTitles: async () => new Map([['r1', 'Dreams with Wren']]),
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
    expect(wordsOf('Café  "OR" café')).toEqual(['cafe', 'or'])
  })
})

describe('a stored chat that cannot be read', () => {
  it('counts as one without messages, and the others are still read', async () => {
    const warned: string[] = []
    const good = { header: { id: 'good' }, inheritedEventCount: 0, read: async () => ({ events: ['hello'] }), close: async () => undefined }
    const chats = readableChats({
      list: async () => ['good', 'old', 'torn'].map(id => ({ header: { id }, revision: '1' })),
      open: async (id: string) => {
        if (id === 'old') throw new Error('migration refused')
        return id === 'good' ? good : { ...good, read: async () => { throw new Error('torn') } }
      },
    } as never, message => warned.push(message))
    await chats.list()
    const read = async (id: string): Promise<unknown> => (await (await chats.open(id as never, 'read')).read(0)).events
    expect([await read('good'), await read('old'), await read('torn'), await read('old')]).toEqual([['hello'], [], [], []])
    expect(warned).toHaveLength(2)
  })
})
