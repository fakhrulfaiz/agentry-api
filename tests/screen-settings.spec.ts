import { describe, expect, it } from 'vitest'
import type { ServerResponse } from 'node:http'
import { ScreenRoutes, type CuaAccessLike } from '../src/gateway/screen.ts'

function reply() {
  const out: { status?: number; body?: Record<string, unknown> } = {}
  const res = { writeHead: (s: number) => { out.status = s }, setHeader: () => undefined, end: (b?: string) => { if (b) out.body = JSON.parse(b) } } as unknown as ServerResponse
  return { res, out }
}

function fake(writable = true) {
  const calls: unknown[] = []
  const access: CuaAccessLike = {
    applications: async () => ({ allowedApps: [{ id: 'a', name: 'Notepad', executablePath: 'C:/n.exe' }], blockedApps: [{ id: 'b', name: 'Mail' }], persistentAvailable: true }),
    applicationIcons: async () => ({ 'C:/n.exe': 'data:image/png;base64,AAAA' }),
    revoke: async id => { calls.push(['revoke', id]) },
    systemInputConfiguration: () => ({ blocked: true, writable }),
    setSystemInputBlocked: async b => { calls.push(['blocked', b]) },
  }
  const ctx = { get: (n: string) => n === 'cuaAccess' ? access : undefined } as never
  return { routes: new ScreenRoutes(ctx), calls }
}

describe('screen settings routes', () => {
  it('lists allowed and refused apps with icons', async () => {
    const { res, out } = reply()
    await fake().routes.apps(res)
    expect(out.body).toMatchObject({ available: true, persistent: true, data: [
      { id: 'a', state: 'allowed', icon: 'data:image/png;base64,AAAA' }, { id: 'b', state: 'refused', icon: null }] })
  })

  it('answers unavailable without a provider', async () => {
    const { res, out } = reply()
    await new ScreenRoutes({ get: () => undefined } as never).apps(res)
    expect(out.body).toMatchObject({ available: false, data: [] })
  })

  it('revokes and reads system input as allowed = not blocked', async () => {
    const f = fake()
    await f.routes.revoke(reply().res, 'a')
    expect(f.calls).toEqual([['revoke', 'a']])
    const { res, out } = reply()
    f.routes.systemInput(res)
    expect(out.body).toEqual({ allowed: false, writable: true })
  })

  it('refuses to change system input when not writable', async () => {
    const { res, out } = reply()
    const req = { [Symbol.asyncIterator]: async function* () { yield Buffer.from('{"allowed":true}') }, headers: {} } as never
    await fake(false).routes.setSystemInput(req, res)
    expect(out.status).toBe(409)
  })
})
