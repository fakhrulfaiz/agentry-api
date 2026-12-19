/** The `set` step: an object built from `name: value` lines. */

import { fillValue, parsed } from './refs.ts'
import type { StepContext } from './runner.ts'

/** @returns the lines that are not empty, split at their first colon; `name` is `''` when there is none. */
export function assignments(text: string): Array<{ name: string; value: string }> {
  return text.split('\n').map(line => line.trim()).filter(Boolean).map((line) => {
    const colon = line.indexOf(':')
    return colon < 1 ? { name: '', value: line } : { name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() }
  })
}

export async function runSetStep(step: StepContext): Promise<{ output: string }> {
  const lines = assignments(String(step.node.fields.values ?? ''))
  if (lines.length === 0 || lines.some(line => line.name === '')) throw new Error('every line needs "name: value"')
  // A value written out is JSON when it reads as JSON (3, true, [1]); one with a reference keeps the data's own type.
  return { output: JSON.stringify(Object.fromEntries(lines.map(({ name, value }) => [name, value.includes('{{') ? fillValue(value, step.refs) : parsed(value)]))) }
}
