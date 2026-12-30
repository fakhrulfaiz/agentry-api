/** publish_site: what is left out, the approval before any upload, the same name going to the same site, Agentry links. */

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ownerId } from '../src/auth/authenticator.ts'
import { mountPublish, PUBLISH_TOOL } from '../src/mount-publish.ts'
import { PublishError, selectFiles } from '../src/publish/files.ts'
import type { NetlifyClient } from '../src/publish/netlify.ts'
import { localReader } from '../src/publish/reader.ts'
import { PublishService } from '../src/publish/service.ts'
import { createVercelClient } from '../src/publish/vercel.ts'
import { PublishedRoutes } from '../src/gateway/published.ts'
import { MemoryStore } from './support/memory-store.ts'

const owner = ownerId('test')

describe('what is left out', () => {
  it('skips secrets, git, node_modules, Agentry files and big files, and needs an index.html', () => {
    const big = 26 * 1024 * 1024
    const result = selectFiles([
      { path: 'index.html', size: 10 }, { path: 'app.js', size: 10 }, { path: '.env', size: 1 }, { path: 'cfg/.env.local', size: 1 },
      { path: 'cert.pem', size: 1 }, { path: 'a/server.key', size: 1 }, { path: 'id_rsa', size: 1 }, { path: '.git/config', size: 1 },
      { path: 'node_modules/x/index.js', size: 1 }, { path: '.agentry-notes/a.md', size: 1 }, { path: 'movie.mp4', size: big }, { path: '../escape.txt', size: 1 },
    ])
    expect(result.kept.map(file => file.path)).toEqual(['index.html', 'app.js'])
    expect(result.skipped).toHaveLength(10)
    expect(() => selectFiles([{ path: 'page.html', size: 1 }])).toThrow(PublishError)
  })
})

async function site(files: Record<string, string>) {
  const cwd = await mkdtemp(join(tmpdir(), 'agentry-publish-'))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(cwd, path.split('/').slice(0, -1).join('/')), { recursive: true })
    await writeFile(join(cwd, path), text)
  }
  return cwd
}

function fixture(options: { token?: string | undefined; publicUrl?: string; outcome?: string } = {}) {
  const calls: string[] = []
  const netlify: NetlifyClient = {
    createSite: (_token, name) => { calls.push(`create ${name}`); return Promise.resolve({ id: 'site_1', url: `https://${name}.netlify.app` }) },
    deploy: (_token, id, zip) => { calls.push(`deploy ${id} ${String(zip.length > 0)}`); return Promise.resolve() },
    deleteSite: (_token, id) => { calls.push(`delete ${id}`); return Promise.resolve() },
    setDomain: () => Promise.resolve(), secure: () => Promise.resolve(true),
  }
  const store = new MemoryStore()
  const dir = join(tmpdir(), `agentry-published-${String(Math.random()).slice(2)}`)
  const service = new PublishService({
    store: () => store, netlifyToken: () => Promise.resolve('token' in options ? options.token : 'fake-netlify-token'),
    ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }), dir, netlify, warn: vi.fn(),
  })
  const asked: string[] = []
  let tool: { execute: (args: unknown, exec: unknown) => Promise<unknown> } | undefined
  const agentCtx = {
    tools: { register: (definition: typeof tool) => { tool = definition } },
    get: (name: string) => name === 'approval' ? { request: (request: { reason: string }) => { asked.push(request.reason); calls.push('asked'); return Promise.resolve(options.outcome ?? 'allowed-once') } } : undefined,
  } as unknown as Context
  const run = async (cwd: string, args: Record<string, unknown>) => {
    await store.ensureOwner(owner)
    mountPublish(agentCtx, { service, reader: localReader(cwd), context: { owner, sessionId: 'sess_1', agentId: 'agent_1', botId: null } })
    return await tool!.execute(args, { agent: {}, callId: 'call_1' })
  }
  return { calls, asked, run, service, store, dir }
}

describe('publish_site', () => {
  it('asks before anything goes up, and uploads nothing when the person says no', async () => {
    const cwd = await site({ 'out/index.html': '<h1>hi</h1>', 'out/.env': 'SECRET=fake', 'out/app.js': '1' })
    const denied = fixture({ outcome: 'rejected' })
    await expect(denied.run(cwd, { folder: 'out', name: 'Loan Calc' })).rejects.toThrow(/did not approve/u)
    expect(denied.calls).toEqual(['asked'])
    expect(await denied.store.published.list(owner)).toEqual([])
    const ok = fixture()
    const result = await ok.run(cwd, { folder: 'out', name: 'Loan Calc' }) as { name: string; url: string; files: number; skipped: string[]; republished: boolean; destination: string }
    expect(ok.calls[0]).toBe('asked')
    expect(ok.asked[0]).toMatch(/^Publish "loan-calc" publicly to Netlify\? 2 files, \d+ B\nLeft out: \.env$/u)
    expect(result).toMatchObject({ name: 'loan-calc', destination: 'netlify', files: 2, skipped: ['.env'], republished: false })
    expect(result.url).toMatch(/^https:\/\/loan-calc-[0-9a-f]{4}\.netlify\.app$/u)
  })

  it('deploys the same name to the same Netlify site', async () => {
    const cwd = await site({ 'index.html': '<h1>hi</h1>' })
    const f = fixture()
    const first = await f.run(cwd, { folder: '.', name: 'demo' }) as { id: string; url: string }
    const second = await f.run(cwd, { folder: '.', name: 'demo' }) as { id: string; url: string; republished: boolean }
    expect(second).toMatchObject({ id: first.id, url: first.url, republished: true })
    expect(f.calls.filter(call => call.startsWith('create'))).toHaveLength(1)
    expect(f.calls.filter(call => call.startsWith('deploy site_1'))).toHaveLength(2)
    expect(await f.store.published.list(owner)).toHaveLength(1)
  })

  it('tells the agent what is missing when there is nowhere to publish', async () => {
    const cwd = await site({ 'index.html': 'x' })
    const f = fixture({ token: undefined })
    await expect(f.run(cwd, { folder: '.' })).rejects.toThrow(/NETLIFY_TOKEN/u)
    expect(f.calls).toEqual([])
  })

  it('refuses a folder outside the workspace', async () => {
    const cwd = await site({ 'index.html': 'x' })
    await expect(fixture().run(cwd, { folder: '../..' })).rejects.toThrow(/inside/u)
  })

  it('publishes to an Agentry link, serves it publicly and unpublishes it', async () => {
    const cwd = await site({ 'index.html': '<h1>home</h1>', 'docs/index.html': '<h1>docs</h1>', 'style.css': 'a{}' })
    const f = fixture({ token: undefined, publicUrl: 'https://agentry.example/' })
    const result = await f.run(cwd, { folder: '.', name: 'my site' }) as { id: string; url: string; destination: string }
    expect(result.destination).toBe('agentry')
    const slug = /\/p\/([^/]+)\/$/u.exec(result.url)![1]!
    expect(result.url).toBe(`https://agentry.example/p/${slug}/`)
    const routes = new PublishedRoutes(f.service)
    const get = async (path: string, method = 'GET') => {
      const out = { status: 0, headers: {} as Record<string, unknown>, body: '' }
      const res = { writeHead: (status: number, headers: Record<string, unknown>) => { out.status = status; out.headers = headers }, end: (body?: Buffer | string) => { out.body = body === undefined ? '' : body.toString() } } as unknown as ServerResponse
      await routes.serve({ method, url: path } as IncomingMessage, res)
      return out
    }
    const home = await get(`/p/${slug}/`)
    expect(home).toMatchObject({ status: 200, body: '<h1>home</h1>' })
    expect(home.headers['Content-Security-Policy']).toBe('sandbox allow-scripts')
    expect(home.headers['Set-Cookie']).toBeUndefined()
    expect((await get(`/p/${slug}/docs`)).status).toBe(308)
    expect((await get(`/p/${slug}/docs/`)).body).toBe('<h1>docs</h1>')
    expect((await get(`/p/${slug}/style.css`)).headers['Content-Type']).toBe('text/css; charset=utf-8')
    expect((await get(`/p/${slug}/../x`)).status).toBe(404)
    expect((await get(`/p/${slug}/`, 'POST')).status).toBe(405)
    expect(await f.service.remove(owner, result.id)).toBe(true)
    expect((await get(`/p/${slug}/`)).status).toBe(404)
    expect(await f.store.published.list(owner)).toEqual([])
    expect(PUBLISH_TOOL).toBe('publish_site')
  })
})

describe('Vercel', () => {
  it('deploys the files as plain static production and answers the project domain', async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = []
    const client = createVercelClient(((url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> })
      return Promise.resolve(new Response(JSON.stringify({ alias: ['demo-abc-team.vercel.app', 'demo-abc.vercel.app'] }), { status: 200 }))
    }) as typeof fetch)
    await expect(client.deploy('t', 'demo-abc', new Map([['index.html', new TextEncoder().encode('hi')]]))).resolves.toBe('https://demo-abc.vercel.app')
    expect(sent[0]!.url).toContain('/v13/deployments')
    expect(sent[0]!.body).toMatchObject({ name: 'demo-abc', target: 'production', projectSettings: { framework: null }, files: [{ file: 'index.html', data: 'aGk=', encoding: 'base64' }] })
  })
})
