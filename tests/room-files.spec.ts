/** Files and the page on bot chat messages: what is stored, what the bot is given, and what is refused. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ATTACHMENT_NOTE_PREFIX } from '../src/files/note.ts'
import { pageNote, parsePage } from '../src/room-page.ts'
import { botsEnabled } from './support/features.ts'
import { filesHarness } from './support/files-harness.ts'

type Harness = Awaited<ReturnType<typeof filesHarness>>
const open: Harness[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(harness => harness.close())) })

async function start() {
  const h = await filesHarness()
  open.push(h)
  const bot = (await h.request('alice', 'POST', '/bots', { model: 'deepseek-flash', name: 'Ada' })).body!['id'] as string
  const room = (await h.request('alice', 'POST', '/rooms', { member_bot_ids: [bot] })).body!['id'] as string
  const send = (body: unknown) => h.request('alice', 'POST', `/rooms/${room}/messages`, body)
  return { h, bot, room, send }
}

describe.skipIf(!botsEnabled)('files in a bot chat', () => {
  it('gives the bot the file with the page it was sent from, and keeps both on the line', async () => {
    const { h, room, send } = await start()
    const file = (await h.upload('alice', 'invoice.txt', 'total 12', 'text/plain')).body!['id'] as string
    const res = await send({ text: 'check this', files: [file], page: { path: '/workflows/wf_1', title: 'Invoices' } })
    expect(res.status).toBe(200)
    expect(res.body!['message']).toMatchObject({ text: 'check this', files: [{ id: file, name: 'invoice.txt', media_type: 'text/plain', bytes: 8 }], page: { path: '/workflows/wf_1', title: 'Invoices' } })
    await vi.waitFor(() => { expect([...h.agents.values()].flatMap(agent => agent.followup.mock.calls)).toHaveLength(1) })
    const content = ([...h.agents.values()].flatMap(agent => agent.followup.mock.calls)[0]![0] as { content: Array<Record<string, unknown>> }).content
    expect(content.map(block => block['type'])).toEqual(['text', 'file', 'text'])
    expect(content[0]!['text']).toBe('[Sent from the Agentry page /workflows/wf_1 "Invoices". Background only: "this" or "here" may mean it.]\ncheck this')
    expect(content[2]!['text']).toBe(`${ATTACHMENT_NOTE_PREFIX} uploads/invoice.txt (text/plain, 8 B)`)
    const lines = (await h.request('alice', 'GET', `/rooms/${room}/messages`)).body!['data'] as unknown[]
    expect(lines[0]).toMatchObject({ files: [{ id: file }] })
  })

  it('takes a file with no words and names the chat after it, but not an empty message or an unknown file', async () => {
    const { h, room, send } = await start()
    const file = (await h.upload('alice', 'invoice.txt', 'x', 'text/plain')).body!['id'] as string
    expect((await send({ text: '', files: ['file_none'] })).status).toBe(404)
    expect((await send({ text: ' ' })).status).toBe(400)
    expect((await send({ text: 'x', files: 'file_1' })).status).toBe(400)
    expect((await send({ text: '', files: [file] })).status).toBe(200)
    expect((await h.request('alice', 'GET', `/rooms/${room}`)).body).toMatchObject({ name: 'invoice.txt' })
    expect(((await h.request('alice', 'GET', `/rooms/${room}/messages`)).body!['data'] as unknown[]).filter(line => (line as { role: string }).role === 'user')).toHaveLength(1)
  })
})

describe.skipIf(!botsEnabled)('where a chat with Agentry is', () => {
  it('decides the tools its session starts with', async () => {
    const h = await filesHarness()
    open.push(h)
    await h.request('alice', 'GET', '/bots')
    const tools = async (place?: string) => {
      const made = await h.request('alice', 'POST', '/rooms', { member_bot_ids: ['agentry_bot'], ...(place === undefined ? {} : { place }) })
      expect(made.body!['place']).toBe(place)
      const id = made.body!['id'] as string
      await h.request('alice', 'POST', `/rooms/${id}/messages`, { text: 'hi' })
      return vi.waitFor(async () => {
        const session = ((await h.request('alice', 'GET', `/agents/sessions?metadata[room_id]=${id}`)).body!['data'] as Array<{ agent: { host_tools: { allow: string[] } } }>)[0]
        expect(session).toBeDefined()
        return session!.agent.host_tools.allow
      })
    }
    expect(await tools('app')).toContain('agent_create')
    expect(await tools()).not.toContain('agent_create')
    expect((await h.request('alice', 'POST', '/rooms', { member_bot_ids: ['agentry_bot'], place: 'moon' })).status).toBe(400)
  })
})

describe('the page a message was sent from', () => {
  it('is one clean line, whatever its title says', () => {
    const page = parsePage({ path: '/c/1', title: 'A ] title\n[with "marks"' })
    expect(pageNote(page)).toBe('[Sent from the Agentry page /c/1 "A title with marks". Background only: "this" or "here" may mean it.]\n')
    expect(pageNote(undefined)).toBe('')
    expect(parsePage(undefined)).toBeUndefined()
    expect(() => parsePage({ path: 'https://x.test' })).toThrow()
    expect(() => parsePage('here')).toThrow()
  })
})
