/** A person's computer reaches the sandbox service through this API: whose it becomes, and what ends the connection. */
import { createServer, get, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { startTestService, type TestService } from '@agentry/sandbox/testing'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { Computers, linkAddress } from '../src/computers/computers.ts'
import { ComputerLink, fromDevice, noteTyped, typedComputer } from '../src/computers/link.ts'
import { SandboxServices } from '../src/sandbox/services.ts'
import { OwnerSecrets } from '../src/secrets/owner-secrets.ts'
import { MemoryStore } from './support/memory-store.ts'

let service: TestService
let server: Server
let computers: Computers
let link: ComputerLink
let keys: Map<string, string>
const sockets: WebSocket[] = []

beforeEach(async () => {
  service = await startTestService()
  keys = new Map([['key-alice', 'alice'], ['key-bob', 'bob']])
  const authenticator: Authenticator = { authenticate: async (req) => {
    const owner = keys.get(String(req.headers.authorization).replace('Bearer ', ''))
    return owner === undefined ? { ok: false, status: 401, code: 'unauthorized', message: 'no' } : { ok: true, principal: { owner: ownerId(owner), roles: new Set(['agentry-user'] as const) } }
  } } as Authenticator
  const store = new MemoryStore()
  const services = new SandboxServices({ env: { url: service.url, key: service.key }, store: () => store.sandboxServices, secretsKey: 'x'.repeat(32), workspacesRoot: '/tmp', warn: () => undefined } as never)
  computers = new Computers(services, fetch, linkAddress('https://agentry.test'))
  link = new ComputerLink({ authenticator, services, computers, secrets: new OwnerSecrets({ key: 'x'.repeat(32), store: () => store as never, warn: () => undefined }), checkMs: 50, known: async (owner) => { await store.ensureOwner(owner) } })
  server = createServer()
  server.on('upgrade', (req, socket, head) => { if (req.url === '/app') void link.app(req, socket, head); else link.linked(req, socket, head) })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
})
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close()
  server.closeAllConnections()
  server.close()
  await service.close()
})

/** Opens the connection; `hello` when the service took it, `closed` when it did not. */
async function open(path: string, headers: Record<string, string>): Promise<{ said: string; gone: Promise<void> }> {
  const socket = new WebSocket(`ws://127.0.0.1:${String((server.address() as AddressInfo).port)}${path}`, { headers } as never)
  sockets.push(socket)
  const gone = new Promise<void>((done) => { socket.addEventListener('close', () => { done() }) })
  const said = await Promise.race([
    new Promise<string>((done) => { socket.addEventListener('message', (event) => { done(String((JSON.parse(String(event.data)) as { type: string }).type)) }) }),
    gone.then(() => 'closed'),
  ])
  return { said, gone }
}
const app = (key: string, device = 'device-0001') => open('/app', { authorization: `Bearer ${key}`, 'x-agentry-device': device, 'x-agentry-device-name': encodeURIComponent('Büro PC') })
/** The answer to one try; Node's own WebSocket asks twice after a 401, the app's client once. */
const refusal = (key: string) => new Promise<number | undefined>((done) => {
  get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: '/app', headers: { authorization: `Bearer ${key}`, 'x-agentry-device': 'device-0001', connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } }, (res) => { res.resume(); done(res.statusCode) })
})
const names = async (owner: string) => (await computers.list(owner)).data.map(computer => [computer.name, computer.connected])

it('the desktop app shares a computer without a code; it is one computer of that person, also after it comes back', async () => {
  expect((await app('nobody')).said).toBe('closed')
  const first = await app('key-alice')
  expect(first.said).toBe('hello')
  expect((await app('key-alice')).said).toBe('hello')
  expect(await names('alice')).toEqual([['Büro PC', true]])
  expect(await names('bob')).toEqual([])
  // The same app id with another person's key is another computer.
  expect((await app('key-bob')).said).toBe('hello')
  expect(await names('bob')).toEqual([['Büro PC', true]])
})

it('a chat knows the computer its newest message was typed on, while that computer is connected', async () => {
  const typed = (owner: string, device?: string): void => { fromDevice({ headers: device === undefined ? {} : { 'x-agentry-device': device } } as never, owner, () => { noteTyped('sess_1') }) }
  await app('key-alice')
  typed('alice', 'device-0001')
  expect(typedComputer('sess_1')).toMatchObject({ name: 'Büro PC' })
  typed('bob', 'device-0001')
  expect(typedComputer('sess_1')).toBeUndefined()
  typed('alice', 'device-0001')
  typed('alice')
  expect(typedComputer('sess_1')).toBeUndefined()
})

it('ends when the key is taken back; a removed computer is refused once, then made anew', async () => {
  const { gone } = await app('key-alice')
  keys.delete('key-alice')
  await gone
  keys.set('key-alice', 'alice')
  const again = await app('key-alice')
  expect(again.said).toBe('hello')
  await computers.remove('alice', (await computers.list('alice')).data[0]!.id)
  await again.gone
  expect(await refusal('key-alice')).toBe(401)
  expect((await app('key-alice')).said).toBe('hello')
  expect(await names('alice')).toHaveLength(1)
})

it('Agentry Link connects here with a code of ours, and only with one', async () => {
  const { code, address } = await computers.newCode('alice')
  expect(address).toBe('https://agentry.test')
  expect((await link.link('WRONG123', 'Laptop')).status).toBe(400)
  const { status, body } = await link.link(code.toLowerCase(), 'Laptop')
  expect(status).toBe(201)
  expect((await link.link(code, 'Laptop')).status).toBe(400)
  expect((await open('/link', { authorization: `Bearer ${String(body['key'])}` })).said).toBe('hello')
  expect((await open('/link', { authorization: 'Bearer agl_default.lnk_no' })).said).toBe('closed')
  expect(await names('alice')).toEqual([['Laptop', true]])
})
