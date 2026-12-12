import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { screenSocketHandler } from '../src/gateway/screen-socket.ts'
import type { AgentrySandboxProvider } from '../src/sandbox/agentry-sandbox-provider.ts'
import type { EnvironmentRecord } from '../src/environment-types.ts'

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) s.closeAllConnections?.(), s.close() })

function listen(server: Server): Promise<number> {
  servers.push(server)
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
}

const record = (extra: Partial<EnvironmentRecord> = {}) => ({ id: 'env_1', provider: 'sandbox', template_id: 'tpl_builtin_desktop', provider_metadata: { sandbox_id: 'sbx_1' }, ...extra }) as unknown as EnvironmentRecord

async function setup(env: EnvironmentRecord | undefined, authed = true) {
  // Upstream "sandbox service": a raw upgrade that echoes bytes, recording the auth header it saw.
  const seen: { path?: string | undefined; auth?: string | undefined; protocol?: string | undefined } = {}
  const upstream = createServer()
  upstream.on('upgrade', (req, socket) => {
    seen.path = req.url
    seen.auth = req.headers['authorization']
    seen.protocol = req.headers['sec-websocket-protocol'] as string
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: binary\r\n\r\n')
    socket.on('data', d => socket.write(d))
  })
  const upPort = await listen(upstream)
  const handler = screenSocketHandler({
    authenticator: { authenticate: async () => authed ? { ok: true, principal: { owner: 'alice', roles: new Set(['agentry-user']) } } : { ok: false, status: 401, code: 'unauthenticated', message: 'no' } } as never,
    environment: async (owner, id) => owner === 'alice' && id === 'env_1' ? env : undefined,
    provider: () => ({ portTarget: (_o: string, id: string, port: number) => ({ url: `http://127.0.0.1:${String(upPort)}/v1/sandboxes/${id}/ports/${String(port)}/`, headers: { Authorization: 'Bearer svc' } }) }) as unknown as AgentrySandboxProvider,
  })
  const front = createServer()
  front.on('upgrade', (req, socket, head) => { void handler(req, socket, head) })
  const port = await listen(front)
  return { port, seen }
}

function connect(port: number, query: string): Promise<{ status: number; body: string; echo?: string; protocol?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ port, host: '127.0.0.1', path: `/v1/agents/screen-socket${query}`, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-protocol': 'binary', 'sec-websocket-key': 'x' } })
    req.on('upgrade', (res, socket) => {
      socket.write('ping')
      socket.once('data', d => { socket.destroy(); resolve({ status: res.statusCode ?? 0, body: '', echo: d.toString(), protocol: res.headers['sec-websocket-protocol'] as string }) })
    })
    req.on('response', (res) => { let body = ''; res.on('data', d => { body += String(d) }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body })) })
    req.on('error', reject)
    req.end()
  })
}

describe('screen socket', () => {
  it('upgrades a desktop of the caller and pipes bytes with the service credentials', async () => {
    const { port, seen } = await setup(record())
    const out = await connect(port, '?environment_id=env_1')
    expect(out).toMatchObject({ status: 101, echo: 'ping', protocol: 'binary' })
    expect(seen).toEqual({ path: '/v1/sandboxes/sbx_1/ports/6080/', auth: 'Bearer svc', protocol: 'binary' })
  })

  it('refuses before upgrading: unauthenticated, not yours, not a desktop', async () => {
    expect((await connect((await setup(record(), false)).port, '?environment_id=env_1')).status).toBe(401)
    expect((await connect((await setup(record())).port, '?environment_id=env_2')).body).toContain('environment_not_found')
    const plain = await connect((await setup(record({ template_id: 'tpl_builtin_standard' } as never))).port, '?environment_id=env_1')
    expect(plain.status).toBe(409)
    expect(plain.body).toContain('not_a_desktop')
  })
})
