import { describe, expect, it } from 'vitest'
import { listInventory } from '../src/connectors/composio-status.ts'

describe('listInventory with the whole app catalog', () => {
  it('asks in batches and puts the answers together', async () => {
    const sizes: number[] = []
    const fetchImpl = (async (_url: unknown, init: { body: string }) => {
      const message = JSON.parse(init.body) as { method: string; params: { arguments?: { toolkits: Array<{ name: string }> } } }
      if (message.method === 'initialize') return new Response('{}', { status: 200 })
      const names = message.params.arguments!.toolkits.map(t => t.name)
      sizes.push(names.length)
      const results = Object.fromEntries(names.map(name => [name, { status: 'active', accounts: [{ id: `${name}_1`, status: 'active' }] }]))
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ successful: true, data: { results } }) }] } }), { status: 200 })
    }) as unknown as typeof fetch
    const result = await listInventory('ck', Array.from({ length: 2322 }, (_, i) => `app${String(i)}`), 'https://composio.test', fetchImpl)
    expect(sizes).toEqual([500, 500, 500, 500, 322])
    expect(result.ok && Object.keys(result.inventory).length).toBe(2322)
  })
})
