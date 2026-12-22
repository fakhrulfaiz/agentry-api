import { describe, expect, it, vi } from 'vitest'
import { ownerId } from '../src/auth/authenticator.ts'
import { SelfContained } from '../src/self-contained.ts'
import { WorkflowRoutes } from '../src/gateway/workflows.ts'
import type { WorkflowRunner } from '../src/workflows/runner.ts'
import { MemoryStore } from './support/memory-store.ts'

const A = ownerId('alice')

describe('a channel message and workflows', () => {
  it('starts the owner’s workflows whose first words it says, as whole words, on their channel', async () => {
    const store = new MemoryStore()
    await store.ensureOwner(A)
    await store.workflows.create(A, {
      id: 'wf_1', title: 'Deploy', revision: 1, format: 1, created_at: 1, updated_at: 1,
      graph: { nodes: [{ id: 't', kind: 'trigger', at: { x: 0, y: 0 }, fields: { triggerType: 'message', match: 'Deploy', channel: 'telegram' } }], edges: [] },
    })
    const start = vi.fn(async () => ({}))
    const routes = new WorkflowRoutes({ store, outside: new SelfContained([], () => undefined) }, { start } as unknown as WorkflowRunner)
    for (const text of ['deploy', ' deploy now', 'Deploy: web']) expect(await routes.message(A, 'telegram', text, undefined)).toEqual(['Deploy'])
    expect(await routes.message(A, 'telegram', 'deployment failed?', undefined)).toEqual([])
    expect(await routes.message(A, 'slack', 'deploy', undefined)).toEqual([])
    expect(await routes.message(ownerId('bob'), 'telegram', 'deploy', undefined)).toEqual([])
    expect(start).toHaveBeenCalledTimes(3)
  })
})
