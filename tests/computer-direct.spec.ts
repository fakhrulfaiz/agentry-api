/** What a computer shares with this server itself: who may use its models, and what is said when it is off. */
import { mkdtempSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DirectComputers } from '../src/computers/direct.ts'
import { OwnModels, OWN_MODELS, type ProviderRegistry } from '../src/computers/models.ts'

const cleanup: Array<() => void> = []
afterEach(() => { for (const end of cleanup.splice(0)) end() })

/** The API's routes on a real server; the bearer token is the person. */
async function api(file?: string) {
  const people = { ann: 'ann', bob: 'bob' } as Record<string, string>
  let models: OwnModels | undefined
  const computers = new DirectComputers({ file, changed: () => { models?.refresh() }, checkMs: 30, seenMs: 300, who: async req => people[String(req.headers.authorization)] })
  const profiles: Array<{ baseURL: string; models: Array<{ id: string; name: string }> }> = []
  models = new OwnModels(computers, async session => session.split('-')[0])
  const registry = { register: (_id: string, profile: never) => { profiles.push(profile); return Object.assign(() => undefined, { replace: (next: never) => { profiles.push(next) } }) } } as unknown as ProviderRegistry
  cleanup.push(models.attach(registry))
  const routes = computers.routes()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const owner = people[String(req.headers.authorization)]!
    const id = /direct\/(.+)$/u.exec(req.url!)?.[1]
    const route = routes.find(one => one.method === req.method && one.pattern.includes(':') === (id !== undefined))!
    void route.handler(req, res, new URL(req.url!, 'http://x'), id === undefined ? {} : { ask_id: id }, { owner, roles: new Set() } as never)
  })
  await new Promise<void>((ready) => { server.listen(0, '127.0.0.1', ready) })
  cleanup.push(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/agents/computers/direct`
  return { base, computers, models, profiles, people }
}

/** A pretend desktop app: answers each question with `reply`, or only hears it. */
async function pc(base: string, who: string, reply: (ask: { id: string; body: { model: string } }) => { status: number; parts: string[] }, answers = true) {
  const headers = { authorization: who, 'x-agentry-device': `device-of-${who}`, 'x-agentry-device-name': encodeURIComponent('Büro PC'), 'content-type': 'application/json' }
  const res = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ models: [{ program: 'ollama', id: 'llama3:8b', context: 8192 }, { program: 'evil', id: 'x' }] }) })
  const over = (async () => {
    let text = ''
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk
      for (let at = text.indexOf('\n\n'); at !== -1; at = text.indexOf('\n\n')) {
        const [kind, data] = [/^event: (.+)$/mu.exec(text.slice(0, at))?.[1], /^data: (.+)$/mu.exec(text.slice(0, at))?.[1]]
        text = text.slice(at + 2)
        if (kind !== 'ask') continue
        const ask = JSON.parse(data!) as { id: string; body: { model: string } }
        const { status, parts } = reply(ask)
        if (!answers) continue
        void fetch(`${base}/${ask.id}`, { method: 'POST', headers, body: new ReadableStream({ async start(c) { c.enqueue(new TextEncoder().encode(`${JSON.stringify({ status })}\n`)); for (const part of parts) { await new Promise(r => setTimeout(r, 5)); c.enqueue(new TextEncoder().encode(part)) } c.close() } }), duplex: 'half' } as RequestInit)
      }
    }
  })().catch(() => undefined)
  return { over, headers }
}

const until = async (test: () => boolean): Promise<void> => { for (let i = 0; i < 200 && !test(); i++) await new Promise(r => setTimeout(r, 10)); expect(test()).toBe(true) }
const chat = async (t: Awaited<ReturnType<typeof api>>, session: string | undefined, model: string) => {
  const headers = new Headers({ 'content-type': 'application/json' })
  t.models.sign({ provider: OWN_MODELS, ...(session === undefined ? {} : { sessionId: session }) }, headers)
  const res = await fetch(`${t.profiles.at(-1)!.baseURL}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ model, stream: true, messages: [] }) })
  return { status: res.status, text: await res.text() }
}

describe('local models of a person\'s computer', () => {
  it('answers a chat of the same person, and nobody else', async () => {
    const t = await api()
    await pc(t.base, 'ann', ask => ({ status: 200, parts: [`data: ${ask.body.model}\n\n`, 'data: [DONE]\n\n'] }))
    await until(() => t.profiles.length > 0)
    const { id, name } = t.profiles.at(-1)!.models[0]!
    expect(name).toBe('llama3:8b (Büro PC)')
    expect(t.profiles.at(-1)!.models).toHaveLength(1)
    expect(await chat(t, 'ann-1', id)).toEqual({ status: 200, text: 'data: llama3:8b\n\ndata: [DONE]\n\n' })
    expect(t.models.list('ann')).toMatchObject([{ id, available: true }])
    expect(t.models.list('bob')).toEqual([])
    for (const session of ['bob-1', undefined]) expect((await chat(t, session, id)).status).toBe(403)
    // Without the relay's own token nothing is answered.
    expect((await fetch(`${t.profiles.at(-1)!.baseURL}/chat/completions`, { method: 'POST', headers: { 'x-agentry-chat': 'ann-1' }, body: '{}' })).status).toBe(401)
  })

  it('another person cannot answer for it', async () => {
    const t = await api()
    const ids: string[] = []
    await pc(t.base, 'ann', (ask) => { ids.push(ask.id); return { status: 0, parts: [] } }, false)
    await until(() => t.profiles.length > 0)
    const answer = t.computers.ask(t.computers.all('ann')[0]!.key, { do: 'model', program: 'ollama', body: {} }).catch((error: Error) => error.message)
    await until(() => ids.length > 0)
    expect((await fetch(`${t.base}/${ids[0]!}`, { method: 'POST', headers: { authorization: 'bob', 'x-agentry-device': 'device-of-ann' }, body: '{"status":200}\n' })).status).toBe(404)
    // Nobody else answered either, so it counts as off.
    expect(await answer).toBe('Büro PC is offline.')
  })

  it('says that the computer is off, also after a restart, and ends when the key is taken back', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'agentry-direct-')), 'computers.json')
    const t = await api(file)
    const { over } = await pc(t.base, 'ann', () => ({ status: 200, parts: [] }))
    await until(() => t.profiles.length > 0)
    const { id } = t.profiles.at(-1)!.models[0]!
    delete t.people['ann']
    await over
    expect((await chat(t, 'ann-1', id)).text).toContain('Büro PC is offline.')
    const again = await api(file)
    await until(() => again.profiles.length > 0)
    expect(again.models.list('ann')).toMatchObject([{ id, available: false, reason: 'Büro PC is offline' }])
    expect((await chat(again, 'ann-1', id)).text).toContain('Büro PC is offline.')
    // The app was installed again: one entry, the one that is on.
    again.people['ann'] = 'ann'
    await fetch(again.base, { method: 'POST', headers: { authorization: 'ann', 'x-agentry-device': 'installed-again', 'x-agentry-device-name': encodeURIComponent('Büro PC') }, body: JSON.stringify({ models: [{ program: 'ollama', id: 'llama3:8b' }] }) })
    expect(again.models.list('ann')).toMatchObject([{ available: true }])
  })
})
