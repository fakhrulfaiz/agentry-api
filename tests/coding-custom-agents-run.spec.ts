/**
 * An owner's own ACP agent (`custom:<id>`) is a coding tool for that owner only: listed in `GET /agents/coding-tools`,
 * run by a direct send through the same host path as Gemini CLI and OpenCode (write fence, allow-list environment plus
 * its own variables), and unknown to everyone else.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { CustomAgents } from '../src/coding/custom-agents.ts'
import { startDirect, untilDirectEnds, type DirectDeps } from '../src/coding/direct.ts'
import { setCodingHost } from '../src/coding/host.ts'
import { detectHostTools, systemDetectDeps } from '../src/coding/host-target.ts'
import { CodingToolsApi } from '../src/coding/routes.ts'
import type { ExternalRun } from '../src/coding/runs.ts'
import type { CodingSettings } from '../src/coding/settings.ts'
import { OwnerSecrets } from '../src/secrets/owner-secrets.ts'
import { hostWith } from './support/coding-host.ts'
import { MemoryStore } from './support/memory-store.ts'

const FAKE = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url))
const alice = ownerId('alice')
const bob = ownerId('bob')
afterEach(() => { setCodingHost(undefined) })

async function setup(options: { sandbox?: boolean } = {}) {
  const store = new MemoryStore()
  for (const who of [alice, bob]) await store.ensureOwner(who)
  const secrets = new OwnerSecrets({ key: 'k'.repeat(32), store: () => store, warn: () => undefined })
  const customAgents = new CustomAgents(secrets)
  const mine = await customAgents.create(alice, { name: 'Mine', command: process.execPath, args: [FAKE, 'env'], env: { MY_API_KEY: 'sk-own-value' } })
  const toolId = `custom:${mine.id}`
  const folder = mkdtempSync(join(tmpdir(), 'custom-run-'))
  const fenced: Array<{ argv: readonly string[]; workspaceRoot: string }> = []
  const sandbox = { confine: async (argv: readonly string[], policy: { workspaceRoot: string }) => { fenced.push({ argv, workspaceRoot: policy.workspaceRoot }); return { argv: [...argv] } } }
  const runs = new Map<string, ExternalRun>()
  setCodingHost(hostWith({
    tools: [],
    customAgents: owner => customAgents.acpAgents(owner as never),
    record: async (_o, run) => { runs.set(run.id, run) },
    findRun: async (_o, _root, id) => runs.get(id),
  }))
  const deps: DirectDeps = {
    ctx: { get: (name: string) => name === 'sandbox' && options.sandbox !== false ? sandbox : undefined } as unknown as Context,
    store: () => ({ sessions: { get: async () => ({ id: 'sess_a' }) }, externalRuns: { list: async () => [...runs.values()] } }) as never,
    ensureLive: async () => undefined,
    liveAgent: () => undefined,
    sandboxIdOf: async () => undefined,
    host: {
      chatOf: async () => ({ workspace: folder }),
      tools: async owner => detectHostTools(systemDetectDeps(), [], await customAgents.acpAgents(owner)),
      source: { PATH: process.env['PATH'], AGENTRY_SECRETS_KEY: 'api-secret' },
    },
  }
  const api = new CodingToolsApi({
    tools: [], secrets, customAgents, direct: deps,
    settings: { read: async () => ({ preferred: null, models: {}, plan: {}, git: null }) } as unknown as CodingSettings,
    signIns: new Map(), requireSession: async () => undefined, subagentOf: async () => undefined,
  })
  return { toolId, folder, fenced, runs, deps, api, input: { owner: alice, sessionId: 'sess_a', to: toolId as never, task: 'go', newSession: false } }
}

describe('custom ACP agents as coding tools', () => {
  it('lists the agent for its owner only, as an installed ACP tool from a custom source', async () => {
    const h = await setup()
    expect(await h.api.toolsFor(alice)).toEqual([expect.objectContaining({ id: h.toolId, name: 'Mine', protocol: 'acp', installed: true, signed_in: true, source: 'custom', command: process.execPath })])
    expect(await h.api.toolsFor(bob)).toEqual([])
    expect(JSON.stringify(await h.api.toolsFor(alice))).not.toContain('sk-own-value')
  })

  it('runs through the host path under the write fence, with its own variables and no Agentry setting', async () => {
    const h = await setup()
    const run = await startDirect(h.deps, h.input)
    expect(run).toMatchObject({ provider: h.toolId, name: 'Mine', status: 'running' })
    await untilDirectEnds(run.id)
    const done = h.runs.get(run.id)!
    expect(done.status).toBe('completed')
    expect(h.fenced).toEqual([expect.objectContaining({ workspaceRoot: h.folder })])
    const text = JSON.stringify(done)
    expect(text).toContain('MY_API_KEY')
    expect(text).not.toContain('AGENTRY_SECRETS_KEY')
    expect(text).not.toContain('sk-own-value')
  })

  it('does not run without the sandbox that fences writes', async () => {
    const h = await setup({ sandbox: false })
    const run = await startDirect(h.deps, h.input)
    await untilDirectEnds(run.id)
    expect(h.runs.get(run.id)).toMatchObject({ status: 'failed' })
    expect(JSON.stringify(h.runs.get(run.id))).toContain('sandbox')
  })

  it('is unknown to another owner and to an id that was never saved', async () => {
    const h = await setup()
    await expect(startDirect(h.deps, { ...h.input, owner: bob })).rejects.toMatchObject({ status: 404, code: 'coding_tool_unavailable' })
    await expect(startDirect(h.deps, { ...h.input, to: 'custom:zzzzzzzz' as never })).rejects.toMatchObject({ status: 404 })
  })
})
