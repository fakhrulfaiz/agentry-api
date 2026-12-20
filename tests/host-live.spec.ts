import { describe, expect, it, vi } from 'vitest'
import { startHostLive } from '../src/browser/host-live.ts'
import type { LiveEvent } from '../src/sandbox/browser-live.ts'

const frame = (data: string) => new Response(JSON.stringify({ data, url: 'https://a.test/', title: 'A', width: 10, height: 5 }), { status: 200 })

describe('host browser live view', () => {
  it('says nothing is open yet, then sends each new picture once, trying the bot before the chat', async () => {
    const sent: LiveEvent[] = []
    const answers: Response[] = [new Response(null, { status: 204 }), new Response(null, { status: 204 }), frame('AA'), frame('AA'), frame('BB')]
    const urls: string[] = []
    const get = vi.fn(async (url: string | URL | Request, init?: RequestInit) => { urls.push(String(url)); expect((init?.headers as Record<string, string>)['authorization']).toBe('Bearer tok'); return answers.shift() ?? new Response(null, { status: 204 }) })
    const stop = startHostLive({ url: 'http://127.0.0.1:5/mcp', token: 'tok', keys: ['bot_a', 'sess_1'], intervalMs: 5, send: (e) => sent.push(e), fetch: get as unknown as typeof fetch })
    await vi.waitFor(() => expect(sent.filter((e) => e.kind === 'frame')).toHaveLength(2))
    stop()
    expect(sent[0]).toEqual({ kind: 'idle', reason: 'not_started' })
    expect(urls[0]).toBe('http://127.0.0.1:5/view/bot_a')
    expect(urls[1]).toBe('http://127.0.0.1:5/view/sess_1')
  })
})
