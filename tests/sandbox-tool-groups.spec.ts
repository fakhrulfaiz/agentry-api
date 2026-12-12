/** `GET /v1/agents/tool_groups` lists the browser and desktop groups from a cache each mount fills. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SandboxToolCache } from '../src/sandbox-tool-cache.ts'
import { setSandboxCredentials } from '../src/sandbox/presets.ts'
import { SandboxRegistry } from '../src/sandbox/registry.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import type { OAIAgent } from '../src/types.ts'
import { openAuthenticator } from './open-auth.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

vi.mock('../src/mount-mcp-tools.ts', async (orig) => ({ ...await orig<typeof import('../src/mount-mcp-tools.ts')>(), mountMcpTools: async () => {} }))

const servers: Server[] = []
beforeEach(() => { setSandboxCredentials({ url: 'http://sbx', key: 'k' }) })
afterEach(async () => {
  setSandboxCredentials(undefined)
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve() }) })))
})

describe('sandbox tool groups', () => {
  it('are empty with a note until a sandbox chat mounts the browser, then list its tools and the templates that provide it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'agentry-sbx-tools-')), 'tools.json')
    // What the browser server offers once mounted (the tools/list result as registered on the chat's agent scope).
    const visible = [{ name: 'mcp__browser__browser_navigate', description: 'Open a page', parameters: { type: 'object' } }, { name: 'mcp__browser__browser_click', description: 'Click' }, { name: 'bash', description: 'not a browser tool' }]
    const registry = new SandboxRegistry('local')
    registry.register(createLocalProvider(join(tmpdir(), 'agentry-sbx-tools-envs')))
    const ctx = { logger: { warn: vi.fn(), info: vi.fn() }, get: () => undefined, tools: { schemas: () => visible } } as unknown as Context
    const api = new AgentsGateway(ctx, openAuthenticator, '/v1', new MemoryStore(), new SessionRegistry(), { ...testGatewayOptions(registry, new FakeSessionQuery()), sandboxToolsFile: file })
    const origin = await new Promise<string>((resolve) => {
      const server = createServer((req, res) => { void api.handle(req, res) })
      servers.push(server)
      server.listen(0, '127.0.0.1', () => { resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`) })
    })
    const groups = async () => ((await (await fetch(`${origin}/v1/agents/tool_groups`)).json()) as { data: any[] }).data

    const before = (await groups()).filter(group => group.source === 'sandbox')
    expect(before.map(group => group.id)).toEqual(['browser', 'desktop'])
    expect(before[0]).toMatchObject({ object: 'agent.tool_group', modes: [], tools: [], tokens: 0, note: 'Shown after the first chat on a sandbox with a browser' })
    expect(before[0].images).toEqual(expect.arrayContaining(['Web and browser', 'Desktop']))
    expect(before[1].images).toEqual(['Desktop'])
    expect((await groups()).filter(group => group.source === 'agentry').length).toBeGreaterThan(5)

    // A sandbox chat mounts the browser: the tools it registered are cached (sorted, with sizes), the others are not.
    const agent = { id: 'a', browser: true } as unknown as OAIAgent
    await (api as unknown as { mountBrowser: (...a: unknown[]) => Promise<void> }).mountBrowser({ get: () => undefined } as unknown as Context, agent, { owner: 'o', sandboxId: 'sbx_1', workspace: '/workspace', sessionId: 's', provider: 'sandbox', environmentId: 'env_1' })
    const browser = (await groups()).find(group => group.id === 'browser')
    expect(browser).toMatchObject({ source: 'sandbox', note: null, tools: [{ name: 'mcp__browser__browser_click', description: 'Click', tokens: expect.any(Number) }, { name: 'mcp__browser__browser_navigate', description: 'Open a page', tokens: expect.any(Number) }] })
    expect(browser.tokens).toBeGreaterThan(0)
    expect((await groups()).find(group => group.id === 'desktop').tools).toEqual([])

    // Kept across a restart.
    await vi.waitFor(() => { expect(JSON.parse(readFileSync(file, 'utf8')).browser.tools).toHaveLength(2) })
    expect(new SandboxToolCache(file).get('browser')!.tools.map(tool => tool.name)).toEqual(['mcp__browser__browser_click', 'mcp__browser__browser_navigate'])
    expect(new SandboxToolCache(file).get('desktop')).toBeUndefined()
  })
})
