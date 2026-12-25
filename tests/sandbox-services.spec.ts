/** Several sandbox services: each sandbox stays on its own, with its own key, and no call falls over to another one. */
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { Readable } from 'node:stream'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSandboxApi } from '@agentry/sandbox/client'
import { startTestService, type TestService } from '@agentry/sandbox/testing'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import type { EnvironmentRecord } from '../src/environment-types.ts'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { createRoutedSandboxProvider } from '../src/sandbox/routed-provider.ts'
import { ask, ENV_SERVICE, serviceAddress, SandboxServices } from '../src/sandbox/services.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const alice = ownerId('alice')
let one: TestService
let two: TestService
let root: string
let store: MemoryStore
beforeEach(async () => {
  one = await startTestService()
  two = await startTestService({ AGENTRY_SANDBOX_SNAPSHOT_DIR: await mkdtemp(join(tmpdir(), 'agentry-snaps-')) })
  root = await mkdtemp(join(tmpdir(), 'agentry-services-'))
  store = new MemoryStore()
  await store.ensureOwner(alice)
})
afterEach(async () => {
  await Promise.all([one.close().catch(() => undefined), two.close().catch(() => undefined)])
  await rm(root, { recursive: true, force: true })
})

const open = async (options: { env?: boolean; here?: boolean } = {}) => {
  const services = new SandboxServices({ env: options.env === false ? undefined : { url: one.url, key: one.key }, store: () => store.sandboxServices, secretsKey: 'x'.repeat(32), workspacesRoot: root, here: options.here === true })
  await services.load()
  return { services, provider: createRoutedSandboxProvider(services) }
}
const record = (id: string, handle: Record<string, string>): EnvironmentRecord => ({ id, object: 'environment', status: 'connected', provider: 'sandbox', provider_metadata: handle, created_at: 1 })

describe('sandboxes on several services', () => {
  it('uses a sandbox on the service it was made on, also after a restart, and never on another', async () => {
    const first = await open()
    const id = await first.services.add({ name: 'Studio', address: `${two.url}/`, key: two.key }, alice)
    const a = await first.provider.create(alice, 'env_a', { name: 'a' })
    const b = await first.provider.create(alice, 'env_b', { name: 'b', service_id: id })
    expect(a.handle).toMatchObject({ service_id: ENV_SERVICE })
    expect(b.handle).toMatchObject({ service_id: id })
    for (const [name, made] of [['env_a', a], ['env_b', b]] as const) await store.environments.create(alice, record(name, made.handle!))

    // A restart: only what is stored is known.
    const { services, provider } = await open()
    const onB = b.handle!['sandbox_id']!
    expect((await provider.api(alice).get(onB)).name).toBe('b')
    expect((await provider.overview(alice))?.sandboxes.size).toBe(2)
    expect(services.credentials(onB)).toMatchObject({ url: two.url, key: two.key, name: expect.any(String) })
    expect(await services.counts()).toEqual(new Map([[ENV_SERVICE, 1], [id, 1]]))

    // One service away: the other's sandboxes are still listed, and the lost one says so.
    await one.close()
    expect([...(await provider.overview(alice))!.sandboxes.keys()]).toEqual([onB])
    await expect(provider.api(alice).get(a.handle!['sandbox_id']!)).rejects.toThrow()

    // Removed: its sandboxes are named as not connected; nothing asks the other service for them.
    await services.remove(id)
    await expect(provider.api(alice).get(onB)).rejects.toThrow('Studio is not connected')
    await expect(provider.exec(record('env_b', b.handle!), 'true')).rejects.toThrow('Studio is not connected')
    expect(services.credentials(onB)).toBeUndefined()
    await two.close()
  })

  it('starts a snapshot only on the service that has it', async () => {
    const { services, provider } = await open()
    const id = await services.add({ name: 'Studio', address: two.url, key: two.key }, alice)
    await writeFile(join(root, 'kept.txt'), 'kept')
    const snapshot = await provider.importSnapshot(alice, Readable.from([execFileSync('tar', ['-cz', '-C', root, '.'])]), { name: 'kept', service_id: id })
    const again = createRoutedSandboxProvider(services)
    // The test service has no machine to unpack files on: only which service is asked matters here.
    services.get(id)!.provider.create = async () => ({ status: 'connected', workspacePath: '/workspace', handle: { sandbox_id: 'sbx_from_kept' } })
    expect((await again.create(alice, 'env_c', { snapshot_id: snapshot.id })).handle).toMatchObject({ service_id: id })
    expect(await again.create(alice, 'env_d', { snapshot_id: snapshot.id, service_id: ENV_SERVICE })).toMatchObject({ status: 'failed', error: 'That snapshot is on another sandbox service' })
  })

  it('keeps an old sandbox on the service that was there before there were several', async () => {
    const { services } = await open({ env: false, here: true })
    const old = await services.add({ name: 'Sandbox service', address: one.url, key: one.key, holds_old: true }, alice)
    await services.add({ name: 'Studio', address: two.url, key: two.key }, alice)
    expect((await open({ env: false, here: true })).services.serviceOf('sbx_from_before')).toBe(old)
  })
})

describe('where new work runs', () => {
  it('is this computer when there is one, else the service of the server, until another is chosen', async () => {
    expect((await open({ here: true })).services.defaultId()).toBeNull()
    expect((await open({ env: false })).services.defaultId()).toBeNull()
    const { services } = await open()
    expect(services.defaultId()).toBe(ENV_SERVICE)
    const id = await services.add({ name: 'Studio', address: two.url, key: two.key }, alice)
    expect(services.defaultId()).toBe(ENV_SERVICE)
    await services.setDefault(id)
    expect((await open()).services.defaultId()).toBe(id)
    await services.remove(id)
    expect(services.defaultId()).toBe(ENV_SERVICE)
    expect((await open()).services.defaultId()).toBe(ENV_SERVICE)
  })
})

describe('adding a service', () => {
  it('takes only an address that answers with the key, once, and keeps the key sealed', async () => {
    const { services } = await open()
    const add = (address: string, key: string) => services.add({ name: 'Studio', address, key }, alice)
    await expect(add(`${one.url}/`, one.key)).rejects.toMatchObject({ code: 'exists' })
    await expect(add(two.url, 'wrong')).rejects.toMatchObject({ code: 'key-rejected' })
    await expect(add('http://example.com', two.key)).rejects.toMatchObject({ code: 'insecure' })
    await expect(services.update(ENV_SERVICE, { name: 'x' }, alice)).rejects.toMatchObject({ code: 'fixed' })
    await expect(services.remove(ENV_SERVICE)).rejects.toMatchObject({ code: 'fixed' })
    expect(services.size).toBe(1)
    const id = await add(two.url, two.key)
    expect(JSON.stringify(await store.sandboxServices.list())).not.toContain(two.key)
    await expect(services.update(id, { key: 'wrong' }, alice)).rejects.toMatchObject({ code: 'key-rejected' })
    expect(services.get(id)?.key).toBe(two.key)
    expect(serviceAddress('http://box.tail1234.ts.net:3090/')).toBe('http://box.tail1234.ts.net:3090')
  })

  it('connected with one person\'s own key where several sign in, it is theirs alone', async () => {
    const { key } = await ask(two, 'faiz', 'POST', '/v1/keys', { name: 'mine' }) as { key: string }
    const several = async (env?: { url: string; key: string }) => {
      const services = new SandboxServices({ env, store: () => store.sandboxServices, secretsKey: 'x'.repeat(32), workspacesRoot: root, here: false, onePerson: false, warn: () => undefined })
      await services.load()
      return services
    }
    const first = await several()
    const id = await first.add({ name: 'Mine', address: two.url, key }, alice)
    await first.setDefault(id)
    const services = await several({ url: one.url, key: one.key })
    const provider = createRoutedSandboxProvider(services)
    expect([services.forNew('alice'), services.forNew('bob')]).toEqual([id, ENV_SERVICE])
    expect(services.list('bob').map(service => service.id)).toEqual([ENV_SERVICE])
    expect(await services.check(id)).toMatchObject({ ok: true, key: { kind: 'access', owner: 'faiz' } })
    expect((await provider.create(ownerId('bob'), 'env_b', { name: 'b', service_id: id })).status).toBe('failed')
    expect((await provider.create(alice, 'env_a', { name: 'a' })).handle).toMatchObject({ service_id: id })
    expect((await provider.overview(ownerId('bob')))?.sandboxes.size).toBe(0)
    // What she makes here and what she makes with the same key elsewhere are in one list.
    expect(await createSandboxApi({ url: two.url, key, owner: 'someone' }).list()).toMatchObject([{ name: 'a' }])
    // In the server's own settings it is nobody's here, so it would make everyone that person.
    expect(await (await several({ url: two.url, key })).check(ENV_SERVICE)).toMatchObject({ ok: false, code: 'one-person' })
  })

  it('is the admin\'s, and no answer holds a key', async () => {
    const { services, provider } = await open()
    const authenticator: Authenticator = { authenticate: req => Promise.resolve({ ok: true as const, principal: { owner: ownerId(String(req.headers['x-owner'])), roles: new Set(['agentry-user' as const]) } }) }
    const options = testGatewayOptions(createLocalProvider(root), new FakeSessionQuery())
    options.sandboxes.register(provider)
    const gateway = new AgentsGateway({ logger: { info() {}, warn() {}, error() {} } } as unknown as Context, authenticator, '/v1', store, new SessionRegistry(), { ...options, sandboxServices: services, admins: ['alice'] })
    const server = http.createServer((req, res) => { void gateway.handle(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const call = async (who: string, method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/agents${path}`, { method, headers: { 'x-owner': who, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const text = await res.text()
      expect(text).not.toContain(two.key)
      return { status: res.status, body: JSON.parse(text) as any }
    }
    try {
      const given = { name: 'Studio', address: two.url, key: two.key }
      expect((await call('bob', 'POST', '/sandbox-services', given)).status).toBe(403)
      expect((await call('bob', 'POST', '/sandbox-services/test', given)).status).toBe(403)
      expect((await call('bob', 'POST', '/sandbox-default', { service_id: null })).status).toBe(403)
      expect((await call('alice', 'POST', '/sandbox-services/test', { ...given, key: 'wrong' })).body).toMatchObject({ ok: false, code: 'key-rejected' })
      expect((await call('alice', 'POST', '/sandbox-services', given)).status).toBe(200)
      const seen = (await call('bob', 'GET', '/sandbox-services')).body
      expect(seen).toMatchObject({ can_manage: false, here: 'server', default_id: ENV_SERVICE, data: [{ id: ENV_SERVICE, managed: true, state: 'ready' }, { name: 'Studio', managed: false }] })
      expect(JSON.stringify(seen)).not.toContain(two.url)
      const id = seen.data[1].id
      const made = await call('bob', 'POST', '/environments', { name: 'b', service_id: id })
      expect(made.body).toMatchObject({ provider: 'sandbox', provider_metadata: { service_id: id } })
      expect((await call('bob', 'POST', '/environments', { name: 'b', service_id: 'sbs_gone' })).status).toBe(400)
      await expect.poll(async () => (await call('bob', 'GET', `/environments/${made.body.id}`)).body.status).toBe('connected')
      expect((await call('alice', 'GET', '/sandbox-services')).body.data[1]).toMatchObject({ sandboxes: 1, address: two.url })

      // A key for a person's own computer, and what they make with it there.
      expect((await call('alice', 'GET', '/sandbox-services')).body.data[1]).toMatchObject({ key: { kind: 'service' } })
      expect(seen.data[1].key).toBeUndefined()
      const own = await call('bob', 'POST', '/sandbox-services/keys', { name: 'Laptop' })
      expect(own).toMatchObject({ status: 201, body: { owner: 'bob', service_id: ENV_SERVICE, address: one.url } })
      const laptop = createSandboxApi({ url: one.url, key: own.body.key, owner: 'someone' })
      const there = await laptop.create({ name: 'from the laptop' })
      expect((await call('alice', 'GET', '/environments/elsewhere')).body.data).toEqual([])
      expect((await call('alice', 'POST', '/environments/elsewhere', { sandbox_id: there.id })).status).toBe(404)
      expect((await call('bob', 'GET', '/environments/elsewhere')).body.data).toMatchObject([{ id: there.id, name: 'from the laptop', service_id: ENV_SERVICE }])
      const used = await call('bob', 'POST', '/environments/elsewhere', { sandbox_id: there.id })
      expect(used).toMatchObject({ status: 201, body: { name: 'from the laptop', provider_metadata: { made_elsewhere: '1' } } })
      expect((await call('bob', 'GET', '/environments/elsewhere')).body.data).toEqual([])
      expect((await call('bob', 'DELETE', `/environments/${used.body.id}?delete_snapshots=true`)).status).toBe(200)
      expect((await laptop.get(there.id)).id).toBe(there.id)
      expect((await call('alice', 'DELETE', `/sandbox-services/keys/${own.body.id}`)).status).toBe(409)
      expect((await call('bob', 'DELETE', `/sandbox-services/keys/${own.body.id}`)).status).toBe(200)
      await expect(laptop.list()).rejects.toMatchObject({ status: 401 })

      // A service that is off: what could not be made there still says which one it was.
      const third = await startTestService()
      await call('alice', 'POST', '/sandbox-services', { name: 'Attic', address: third.url, key: third.key })
      const attic = (await call('alice', 'GET', '/sandbox-services')).body.data[2].id
      await third.close()
      const lost = await call('bob', 'POST', '/environments', { name: 'c', service_id: attic })
      await expect.poll(async () => (await call('bob', 'GET', `/environments/${lost.body.id}`)).body, { timeout: 5000 }).toMatchObject({ status: 'failed', error: 'Attic is not reachable', provider_metadata: { service_id: attic } })
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
