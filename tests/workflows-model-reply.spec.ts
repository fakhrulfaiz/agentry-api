import { describe, expect, it } from 'vitest'
import { decisionInstruction, parseDecision, parseStructured, structuredInstruction } from '../src/workflows/model-reply.ts'

const choices = [{ name: 'billing', description: 'money' }, { name: 'support', description: 'broken' }]

describe('parseDecision', () => {
  it('reads a decision out of prose and a fenced block', () => {
    expect(parseDecision('Sure: {"choices":["billing"]} done', choices, false)).toEqual({ ok: true, names: ['billing'] })
    expect(parseDecision('```json\n{"choices": ["support"]}\n```', choices, false)).toEqual({ ok: true, names: ['support'] })
  })

  it('matches choice names ignoring case and spacing and returns the configured spelling', () => {
    expect(parseDecision('{"choices":[" Billing "]}', choices, false)).toEqual({ ok: true, names: ['billing'] })
  })

  it('collapses a repeated choice', () => {
    expect(parseDecision('{"choices":["billing","Billing"]}', choices, true)).toEqual({ ok: true, names: ['billing'] })
  })

  it('rejects a name that is not a choice, two choices when several are not allowed, and an empty list', () => {
    expect(parseDecision('{"choices":["sales"]}', choices, false)).toEqual({ ok: false, problem: expect.stringContaining('sales') })
    expect(parseDecision('{"choices":["billing","support"]}', choices, false)).toEqual({ ok: false, problem: expect.stringContaining('exactly one') })
    expect(parseDecision('{"choices":[]}', choices, true)).toEqual({ ok: false, problem: expect.stringContaining('at least one') })
  })

  it('says the reply was not JSON when none is found', () => {
    expect(parseDecision('billing', choices, false)).toEqual({ ok: false, problem: expect.stringContaining('JSON') })
  })

  it('lists every choice with its description in the instruction', () => {
    const text = decisionInstruction(choices, true)
    expect(text).toContain('billing: money')
    expect(text).toContain('support: broken')
  })
})

describe('parseStructured', () => {
  const fields = [{ name: 'total', type: 'number' as const, description: '' }, { name: 'tags', type: 'list' as const, description: '' }, { name: 'who', type: 'string' as const, description: '' }]

  it('checks structured fields for presence and type, a list being an array of strings', () => {
    expect(parseStructured('{"total": 4, "tags": ["a"], "who": "Ann"}', fields)).toEqual({ ok: true, json: { total: 4, tags: ['a'], who: 'Ann' } })
    expect(parseStructured('{"total": "4", "tags": ["a"], "who": "Ann"}', fields)).toEqual({ ok: false, problem: expect.stringContaining('total') })
    expect(parseStructured('{"total": 4, "tags": [1], "who": "Ann"}', fields)).toEqual({ ok: false, problem: expect.stringContaining('tags') })
    expect(parseStructured('{"total": 4, "tags": []}', fields)).toEqual({ ok: false, problem: expect.stringContaining('who') })
  })

  it('says the reply was not JSON when none is found', () => {
    expect(parseStructured('nope', fields)).toEqual({ ok: false, problem: expect.stringContaining('JSON') })
  })

  it('names each field in the instruction', () => {
    expect(structuredInstruction(fields)).toContain('total')
  })
})
