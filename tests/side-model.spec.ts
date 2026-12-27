/** `/agents/side-model`: an admin picks one model for titles and learning; without one each chat's own model does them. */
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { expect, it } from 'vitest'
import { SideModelApi } from '../src/model-providers/side-model.ts'

function setup(roles: string[] = ['agentry-admin']) {
  const row = { ns: 'auxiliary-model', value: { model: 'automatic', candidates: [] } as Record<string, unknown> }
  const api = new SideModelApi({
    settings: () => ({ describe: () => [row], update: (_ns, patch) => { if ('candidates' in patch) throw new Error('not a live field'); row.value = { ...row.value, ...patch }; return Promise.resolve() } }),
    providerOf: model => Promise.resolve(model === 'cheap/one' ? 'openrouter' : undefined),
  })
  const call = async (method: string, body?: unknown) => {
    const out = { status: 0, body: {} as Record<string, unknown> }
    const res = { writeHead(status: number) { out.status = status; return res }, setHeader() {}, set statusCode(status: number) { out.status = status }, end(text: string) { out.body = JSON.parse(text) as Record<string, unknown> } }
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body ?? {}))]), { headers: {}, method })
    await api.routes().find(route => route.method === method)!.handler(req as never, res as unknown as ServerResponse, new URL('http://x/'), {}, { owner: 'o', roles: new Set(roles) } as never)
    return out
  }
  return { api, call, row }
}

it('keeps the picked model with its provider', async () => {
  const { call, row } = setup()
  expect((await call('GET')).body).toMatchObject({ model: null, can_configure: true })
  expect((await call('POST', { model: 'cheap/one' })).body).toMatchObject({ model: 'cheap/one', provider: 'openrouter' })
  expect((await call('POST', { model: 'nobody/has' })).status).toBe(400)
  expect((await call('POST', { model: null })).body).toMatchObject({ model: null })
  expect(row.value).toEqual({ model: 'automatic', candidates: [] })
})

it('is for admins, and lets go when its provider is removed', async () => {
  const visitor = setup([])
  expect((await visitor.call('POST', { model: 'cheap/one' })).status).toBe(403)
  expect((await visitor.call('GET')).body).toMatchObject({ can_configure: false })
  const { api, call } = setup()
  await call('POST', { model: 'cheap/one' })
  await api.providerRemoved('other')
  expect((await call('GET')).body['model']).toBe('cheap/one')
  await api.providerRemoved('openrouter')
  expect((await call('GET')).body['model']).toBeNull()
})
