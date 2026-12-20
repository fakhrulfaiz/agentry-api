import { afterEach, describe, expect, it, vi } from 'vitest'
import { startHostRelay } from '../src/browser/host-relay.ts'
import { BrowserLiveHub, type LiveEvent } from '../src/sandbox/browser-live.ts'

const frame = (data: string) => new Response(JSON.stringify({ data, url: 'https://a.test/', title: 'A', width: 1280, height: 800 }), { status: 200 })
const key = { owner: 'me', sessionId: 'sess_1', environmentId: 'env_this_computer' }

describe('the app browser through the live-view hub', () => {
  let hub: BrowserLiveHub
  afterEach(() => { hub.stop() })

  it('shows the page, takes the person\'s input in order while they have control, and gives the size back after', async () => {
    const posts: unknown[] = []
    let open = false
    const get = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)['authorization']).toBe('Bearer tok')
      if (String(url) === 'http://127.0.0.1:5/view/sess_1') return open ? frame('AA') : new Response(null, { status: 204 })
      expect(String(url)).toBe('http://127.0.0.1:5/input/sess_1')
      posts.push(JSON.parse(String(init?.body)))
      return new Response(null, { status: 204 })
    })
    hub = new BrowserLiveHub({ minIntervalMs: 1 })
    const sent: LiveEvent[] = []
    hub.attach(key, () => startHostRelay({ url: 'http://127.0.0.1:5/mcp', token: 'tok', chat: 'sess_1', watchMs: 5, activeMs: 5, fetch: get as unknown as typeof fetch }), (e) => sent.push(e))
    await vi.waitFor(() => { expect(sent[0]).toEqual({ kind: 'idle', reason: 'not_started' }) })
    open = true
    await vi.waitFor(() => { expect(sent.some(e => e.kind === 'frame' && e.url === 'https://a.test/')).toBe(true) })

    const grant = hub.takeControl('me', 'sess_1')
    hub.input('me', 'sess_1', grant.controlId, [{ type: 'resize', width: 900, height: 700 }])
    hub.input('me', 'sess_1', grant.controlId, [{ type: 'mouse', action: 'down', x: 5, y: 6 }])
    hub.input('me', 'sess_1', grant.controlId, [{ type: 'mouse', action: 'up', x: 5, y: 6 }])
    hub.releaseControl('me', 'sess_1')
    await vi.waitFor(() => { expect(posts).toHaveLength(4) })
    const methods = (posts as Array<{ commands: Array<{ method: string; params: { type?: string } }> }>).map(p => p.commands[0]!.params.type ?? p.commands[0]!.method)
    expect(methods).toEqual(['Emulation.setDeviceMetricsOverride', 'mousePressed', 'mouseReleased', 'Emulation.clearDeviceMetricsOverride'])
  })
})
