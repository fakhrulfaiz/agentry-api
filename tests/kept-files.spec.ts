import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createLocalProvider } from '../src/environment/local.ts'
import { folderKeptFiles } from '../src/files/kept-files.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { openAuthenticator } from './open-auth.ts'
import { testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'

const dirs: string[] = []
const temp = async () => { const dir = await mkdtemp(join(tmpdir(), 'kept-')); dirs.push(dir); return dir }
afterAll(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) })

describe('folderKeptFiles', () => {
  it('keeps, returns and forgets the files of one chat', async () => {
    const kept = folderKeptFiles(await temp())
    await kept.put('sess_a', 'out/report.md', Buffer.from('done'))
    await kept.put('sess_b', 'report.md', Buffer.from('other'))
    expect((await kept.get('sess_a', 'out/report.md'))?.toString()).toBe('done')
    await kept.remove('sess_a')
    expect(await kept.get('sess_a', 'out/report.md')).toBeUndefined()
    expect((await kept.get('sess_b', 'report.md'))?.toString()).toBe('other')
  })

  it('refuses a path outside the chat', async () => {
    const kept = folderKeptFiles(await temp())
    await kept.put('sess_a', '../escape.txt', Buffer.from('x'))
    expect(await kept.get('sess_a', '../escape.txt')).toBeUndefined()
  })
})

describe('a handed-over file', () => {
  it('is still served after the workspace lost it, until the chat is deleted', async () => {
    const workspace = await temp()
    const ctx = {
      get: () => undefined,
      agents: { create: async () => ({ agent: { cancel: () => {} }, dispose: async () => {} }), get: () => undefined },
      sessions: { get: () => undefined },
      tools: { schemas: () => [] },
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
      logger: { warn: () => {}, info: () => {} },
    } as unknown as Context
    const options = { ...testGatewayOptions(createLocalProvider(await temp())), workspacesRoot: await temp() }
    const api = new AgentsGateway(ctx, openAuthenticator, '/v1', new MemoryStore(), new SessionRegistry(), options)
    const server = createServer((req, res) => { void api.handle(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const root = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1/agents/sessions`
    try {
      const made = await fetch(root, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: { model: 'deepseek-chat' }, environment: { type: 'local', workspace_directory: workspace } }),
      })
      const { id } = await made.json() as { id: string }
      await writeFile(join(workspace, 'report.md'), 'the report')
      api.applySessionEvent(id, { type: 'deliverables/presented', seq: 1, time: 1, data: { files: [{ path: join(workspace, 'report.md') }] } } as unknown as SessionEvent)
      await api.keptSettled()
      await rm(join(workspace, 'report.md'))

      const got = await fetch(`${root}/${id}/artifacts/report.md`)
      expect(got.status).toBe(200)
      expect(await got.text()).toBe('the report')

      await fetch(`${root}/${id}`, { method: 'DELETE' })
      expect(await folderKeptFiles(join(options.workspacesRoot, '.kept')).get(id, 'report.md')).toBeUndefined()
    } finally {
      server.close()
    }
  })
})
