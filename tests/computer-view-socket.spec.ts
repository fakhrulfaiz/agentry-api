/** A shared window, live or controlled by hand, through this API: only for the owner of that computer. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { startTestService, type TestService } from '@agentry/sandbox/testing'
import { ownerId, type Authenticator } from '../src/auth/authenticator.ts'
import { Computers } from '../src/computers/computers.ts'
import { viewSocketHandler } from '../src/computers/view-socket.ts'
import { SandboxServices } from '../src/sandbox/services.ts'
import { MemoryStore } from './support/memory-store.ts'

const WINDOW = 'win_aaaaaaaa'
let service: TestService
let server: Server
let computers: Computers
const sockets: WebSocket[] = []

beforeEach(async () => {
  service = await startTestService()
  const authenticator = { authenticate: async (req: { headers: { authorization?: string } }) => {
    const owner = /^Bearer key-(\w+)$/u.exec(String(req.headers.authorization))?.[1]
    return owner === undefined ? { ok: false, status: 401, code: 'unauthorized', message: 'no' } : { ok: true, principal: { owner: ownerId(owner), roles: new Set(['agentry-user'] as const) } }
  } } as unknown as Authenticator
  const store = new MemoryStore()
  const services = new SandboxServices({ env: { url: service.url, key: service.key }, store: () => store.sandboxServices, secretsKey: 'x'.repeat(32), workspacesRoot: '/tmp', here: false, warn: () => undefined })
  computers = new Computers(services)
  const view = viewSocketHandler({ authenticator, computers })
  server = createServer()
  server.on('upgrade', (req, socket, head) => { void view(req, socket, head) })
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
})
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close()
  server.closeAllConnections()
  server.close()
  await service.close()
})

async function connect(url: string, authorization: string): Promise<{ socket: WebSocket; told: string[]; opened: boolean }> {
  const socket = new WebSocket(url, { headers: { authorization } } as never)
  sockets.push(socket)
  const told: string[] = []
  socket.addEventListener('message', (event) => { told.push(String(event.data)) })
  const opened = await new Promise<boolean>((done) => { socket.addEventListener('open', () => { done(true) }); socket.addEventListener('close', () => { done(false) }) })
  return { socket, told, opened }
}

it('shows and controls a window for its owner alone, and passes control on unread', async () => {
  const { code } = await computers.newCode('alice')
  const made = await (await fetch(`${service.url}/v1/computers/link`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Laptop' }) })).json() as { id: string; key: string }
  const app = await connect(`${service.url.replace('http', 'ws')}/v1/computers/socket`, `Bearer ${made.key}`)
  app.socket.send(JSON.stringify({ type: 'windows', stops: 0, control: true, windows: [{ id: WINDOW, title: 'Budget', app: 'EXCEL.EXE' }] }))
  await expect.poll(async () => (await computers.list('alice')).data[0]?.windows.length).toBe(1)
  const view = (who: string, query: Record<string, string>) => connect(`ws://127.0.0.1:${String((server.address() as AddressInfo).port)}/?${new URLSearchParams({ computer_id: made.id, window: WINDOW, ...query }).toString()}`, `Bearer ${who}`)

  expect((await view('nobody', {})).opened).toBe(false)
  expect((await view('key-bob', {})).opened).toBe(false)
  expect((await view('key-alice', { window: 'win_bbbbbbbb' })).opened).toBe(false)
  expect((await view('key-alice', { window: '../control' })).opened).toBe(false)
  expect((await view('key-alice', { kind: 'other' })).opened).toBe(false)

  const live = await view('key-alice', {})
  await expect.poll(() => live.told).toEqual([JSON.stringify({ type: 'state', state: 'waiting' })])
  const control = await view('key-alice', { kind: 'control' })
  control.socket.send('sealed')
  await expect.poll(() => app.told.map(m => JSON.parse(m) as { type: string; data?: string }).find(m => m.type === 'control')?.data).toBe('sealed')
})
