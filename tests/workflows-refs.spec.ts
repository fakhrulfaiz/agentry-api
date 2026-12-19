import { describe, expect, it } from 'vitest'
import { evalCondition } from '../src/workflows/conditions.ts'
import { fill } from '../src/workflows/refs.ts'

const refs = { input: '{"a":{"b":7}}', byName: new Map([['Fetch', 'hello {{input}}'], ['Code.v2', '{"n":"x"}']]) }

describe('fill', () => {
  it('puts in the input, a step and a field of a step, once', () => {
    expect(fill('{{ input.a.b }}|{{Fetch}}|{{Code.v2.n}}|{{Code.v2}}', refs)).toBe('7|hello {{input}}|x|{"n":"x"}')
  })

  it('leaves a name that is no step, and is empty for a missing field', () => {
    expect(fill('{{nobody}} [{{Fetch.x}}]', refs)).toBe('{{nobody}} []')
  })
})

describe('the newer conditions', () => {
  it.each<[string, string, string, string | undefined, 'yes' | 'no']>([
    ['not_contains', 'err', 'fine', undefined, 'yes'], ['starts_with', 'Re:', ' Re: hi', undefined, 'yes'],
    ['matches', '^\\d+$', '42', undefined, 'yes'], ['matches', '(', '42', undefined, 'no'],
    ['greater_than', '10', '11', undefined, 'yes'], ['greater_than', '10', 'many', undefined, 'no'], ['less_than', '10', '', undefined, 'no'],
    ['equals', 'open', '{"issue":{"state":"open"}}', 'issue.state', 'yes'], ['not_empty', '', '{"a":1}', 'b', 'no'],
  ])('%s %j on %j at %s is %s', (operator, value, input, path, expected) => {
    expect(evalCondition(operator, value, input, path)).toBe(expected)
  })
})
