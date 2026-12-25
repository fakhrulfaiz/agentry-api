/**
 * The `app` step: one action of a connected app (Composio), with arguments the owner wrote. It runs
 * without asking: writing the step is the permission.
 */

import type { OwnerId } from '../auth/authenticator.ts'
import { fillValue, type Refs } from './refs.ts'
import type { StepContext } from './runner.ts'

const OUTPUT_CAP = 100_000

export interface AppStepDeps {
  call(owner: OwnerId, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ data: unknown } | { error: string }>
}

/** References are filled inside the parsed JSON's strings, so incoming data cannot add arguments. */
const fillDeep = (value: unknown, refs: Refs): unknown => {
  if (typeof value === 'string') return fillValue(value, refs)
  if (Array.isArray(value)) return value.map(item => fillDeep(item, refs))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillDeep(item, refs)]))
}

/** The `args` field of a step: a JSON object with its references filled. */
export function argumentsOf(step: StepContext): Record<string, unknown> {
  let args: unknown
  try {
    args = JSON.parse(String(step.node.fields.args ?? '').trim() || '{}')
  } catch {
    args = undefined
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('the arguments must be a JSON object; put references in quotes')
  return fillDeep(args, step.refs) as Record<string, unknown>
}

export async function runAppStep(deps: AppStepDeps, step: StepContext): Promise<{ output: string }> {
  const tool = String(step.node.fields.tool ?? '')
  if (tool === '') throw new Error('choose an action')
  const result = await deps.call(step.owner, tool, argumentsOf(step), step.signal)
  if ('error' in result) throw new Error(result.error)
  return { output: (typeof result.data === 'string' ? result.data : JSON.stringify(result.data) ?? '').slice(0, OUTPUT_CAP) }
}
