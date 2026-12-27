import { describe, expect, it, vi } from 'vitest'
import { createDelegatePresets, delegatePresetId, type PresetRow } from '../src/delegate/presets.ts'

const baseRows: PresetRow[] = [{ id: 'base-row', name: 'some-plugin' }]

function harness() {
  const definitions = new Map<string, { plugins: PresetRow[] }>()
  const unregistered: string[] = []
  const registry = {
    async register(definition: { id: string; plugins: PresetRow[] }) {
      definitions.set(definition.id, definition)
      return async () => { unregistered.push(definition.id) }
    },
  }
  const presets = createDelegatePresets({ presets: () => registry as never, rows: () => baseRows, graceMs: 10 })
  return { presets, definitions, unregistered }
}

import runtime from '../src/delegate/runtime.ts'
import { setDelegateRuntimeHost } from '../src/delegate/host.ts'

describe('delegate presets', () => {
  it('keys a preset by owner, agent and sandbox', () => {
    expect(delegatePresetId('alice', 'agent_1', undefined)).toBe('agentry-delegate-alice-agent_1-local')
    expect(delegatePresetId('alice', 'agent_1', 'sbx_9')).toBe('agentry-delegate-alice-agent_1-sbx_9')
  })

  it('registers the target runtime beside the base rows for a local chat', async () => {
    const { presets, definitions } = harness()
    const lease = await presets.acquire('alice', 'agent_1')
    expect(lease.presetId).toBe(delegatePresetId('alice', 'agent_1', undefined))
    expect(definitions.get(lease.presetId)?.plugins).toEqual([
      ...baseRows,
      {
        id: 'agentry-delegate-runtime',
        name: '@agentry/api/delegate-runtime',
        config: { owner: 'alice', agentId: 'agent_1' },
      },
    ])
    await presets.dispose()
  })

  it('puts the target runtime inside the same sandbox group with the base rows', async () => {
    const { presets, definitions } = harness()
    const lease = await presets.acquire('alice', 'agent_1', { owner: 'alice', sandboxId: 'sbx_9', workspace: '/workspace' })
    const [group] = definitions.get(lease.presetId)!.plugins
    expect(group).toMatchObject({ id: 'agentry-sandbox', name: 'cordis:group', group: true })
    expect(group?.config).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'agentry-sbx-runtime', config: { owner: 'alice', sandboxId: 'sbx_9', workspace: '/workspace' } }),
      baseRows[0],
      { id: 'agentry-delegate-runtime', name: '@agentry/api/delegate-runtime', config: { owner: 'alice', agentId: 'agent_1', sandbox: { owner: 'alice', sandboxId: 'sbx_9', workspace: '/workspace' } } },
    ]))
    await presets.dispose()
  })

  it('shares one registration between leases and evicts on update or delete', async () => {
    const { presets, unregistered } = harness()
    const first = await presets.acquire('alice', 'agent_1')
    const second = await presets.acquire('alice', 'agent_1')
    expect(presets.registered()).toHaveLength(1)
    await first[Symbol.asyncDispose]()
    await second[Symbol.asyncDispose]()
    expect(unregistered).toEqual([])
    await presets.evictAgent('agent_1')
    expect(unregistered).toEqual([first.presetId])
    expect(presets.registered()).toEqual([])
  })

  it('does not evict a different agent', async () => {
    const { presets, unregistered } = harness()
    const lease = await presets.acquire('alice', 'agent_1')
    const spy = vi.fn()
    await presets.evictAgent('agent_2')
    expect(unregistered).toEqual([])
    expect(spy).not.toHaveBeenCalled()
    await presets.dispose()
    expect(unregistered).toEqual([lease.presetId])
  })
})

describe('delegate preset rows', () => {
  it('leave out DSH schedule tools, also inside groups', async () => {
    const { withoutRow } = await import('../src/delegate/presets.ts')
    const rows = [{ id: 'a', name: 'x' }, { id: 'g', name: 'cordis:group', config: [{ id: 'tool-schedule', name: 's' }, { id: 'b', name: 'y' }] }]
    expect(withoutRow(rows, 'tool-schedule')).toEqual([{ id: 'a', name: 'x' }, { id: 'g', name: 'cordis:group', config: [{ id: 'b', name: 'y' }] }])
  })
})

describe('the setup a delegated agent shares', () => {
  it('tells it how approvals work once, however many children it serves', async () => {
    let created!: (event: unknown) => void
    const context = vi.fn()
    setDelegateRuntimeHost({ applySetup: async () => undefined } as never)
    try {
      await runtime.apply({ on: (_name: string, fn: typeof created) => { created = fn }, get: () => ({}), systemPrompt: { context, getContextOrder: () => 1 } } as never, { owner: 'alice', agentId: 'agent_1' } as never)
      for (const id of ['c1', 'c2']) created({ agent: { session: { id, append: vi.fn() } } })
      expect(context).toHaveBeenCalledTimes(1)
    } finally { setDelegateRuntimeHost(undefined) }
  })
})
