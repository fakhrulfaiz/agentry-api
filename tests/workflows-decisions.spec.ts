import { describe, expect, it, vi } from 'vitest'
import { runDecision } from '../src/workflows/decisions.ts'

const choices = [{ name: 'billing', description: 'money' }, { name: 'support', description: 'broken' }]
const answer = (body: unknown, status = 200) => vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify(body), { status }))
const run = (fetchFn: ReturnType<typeof answer>, extra: Partial<Parameters<typeof runDecision>[1]> = {}) => runDecision(
  { fetch: fetchFn as unknown as typeof fetch, connection: async () => ({ baseUrl: 'https://openrouter.ai/api/v1/', apiKey: 'sk-test' }) },
  { provider: 'openrouter', model: 'typesafe/jev-1.13', state: 'I was charged twice', instructions: '', choices, multiple: false, minProbability: 0.5, signal: new AbortController().signal, ...extra },
)
const choice = (winner: string, probabilities: Record<string, number>) => ({ answers: { pick: { type: 'choice', choice: winner, probabilities, confidence: probabilities[winner] } }, usage: { input_tokens: 10, output_tokens: 0 } })

describe('runDecision', () => {
  it('sends the choices plus a catch-all with the key, and takes the winner', async () => {
    const fetchFn = answer(choice('billing', { billing: 0.9, support: 0.05, other: 0.05 }))
    expect(await run(fetchFn)).toEqual({ output: 'billing', branches: ['billing'], usage: { inputTokens: 10, outputTokens: 0 } })
    const [url, init] = fetchFn.mock.calls[0]!
    expect(url).toBe('https://openrouter.ai/api/v1/decisions')
    expect((init!.headers as Record<string, string>).authorization).toBe('Bearer sk-test')
    const sent = JSON.parse(init!.body as string)
    expect(sent).toMatchObject({ model: 'typesafe/jev-1.13', state: 'I was charged twice', questions: { pick: { type: 'choice', criteria: { billing: 'money', support: 'broken', other: expect.any(String) } } } })
  })

  it('takes every choice at or above the minimum when several are allowed', async () => {
    const fetchFn = answer(choice('billing', { billing: 0.55, support: 0.4, other: 0.05 }))
    expect((await run(fetchFn, { multiple: true, minProbability: 0.35 })).branches).toEqual(['billing', 'support'])
  })

  it('goes to else for the catch-all, a low winner, a refusal and a missing answer', async () => {
    expect((await run(answer(choice('other', { billing: 0.1, support: 0.1, other: 0.8 })))).branches).toEqual(['else'])
    expect((await run(answer(choice('billing', { billing: 0.4, support: 0.3, other: 0.3 })))).branches).toEqual(['else'])
    expect((await run(answer({ answers: { pick: { type: 'refusal' } } }))).branches).toEqual(['else'])
    expect((await run(answer({ answers: {} }))).branches).toEqual(['else'])
  })

  it('fails with the provider message on an error', async () => {
    await expect(run(answer({ error: { message: 'no credit' } }, 402))).rejects.toThrow('402')
  })

  it('fails when the provider has no connection', async () => {
    await expect(runDecision({ fetch: fetch, connection: async () => undefined }, { provider: 'x', model: 'm', state: 's', instructions: '', choices, multiple: false, minProbability: 0.5, signal: new AbortController().signal })).rejects.toThrow('no address or key')
  })
})
