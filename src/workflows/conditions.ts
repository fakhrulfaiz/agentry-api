/** The fixed condition operators (spec §7.4). No expressions are evaluated. */

import { fieldOf } from './refs.ts'

/** The most text a pattern is tried on, so a slow pattern cannot hold the server. */
const MATCH_LIMIT = 10_000

function matches(pattern: string, text: string): boolean {
  try {
    return new RegExp(pattern).test(text.slice(0, MATCH_LIMIT))
  } catch {
    return false
  }
}

const number = (text: string): number => (text.trim() === '' ? Number.NaN : Number(text))

export function evalCondition(operator: string, value: string, input: string, path?: string): 'yes' | 'no' {
  const tested = path === undefined || path === '' ? input : fieldOf(input, path)
  const text = tested.trim()
  const holds = operator === 'equals' ? text === value
    : operator === 'contains' ? tested.includes(value)
      : operator === 'not_contains' ? !tested.includes(value)
        : operator === 'starts_with' ? text.startsWith(value)
          : operator === 'matches' ? matches(value, text)
            : operator === 'greater_than' ? number(text) > number(value)
              : operator === 'less_than' ? number(text) < number(value)
                : operator === 'empty' ? text === ''
                  : operator === 'not_empty' ? text !== ''
                    : operator === 'length_gt' && text.length > Number(value)
  return holds ? 'yes' : 'no'
}
