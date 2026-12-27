/** Helpers shared by the gateway modules. */

import { isOwnModel, OWN_MODELS } from '../computers/models.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { AgentsApiRequestError } from '../errors.ts'

/**
 * Read the `project_id` of a session create or update body. `null` (and an
 * empty string, as sent by a query form) means unfiled; `undefined` leaves the
 * current attachment alone.
 * @param value - raw body field.
 * @returns the project id, `null` for unfiled, or `undefined` when omitted.
 * @throws AgentsApiRequestError 400 when the value is not a string or null.
 */
export function sessionProjectId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new AgentsApiRequestError('Field "project_id" must be a string or null', 400, 'bad_request')
  return value
}

/**
 * Find the provider that lists a model, and whether the model is known at all.
 * `known` is `false` only when every provider's list was read and none had the
 * model; it is `undefined` when the lists cannot say (no `llm` service, or a
 * provider failed to list).
 * @param ctx - host context.
 * @param model - model id.
 * @param fallback - `agentDefaultModel` provider.
 */
export async function lookUpModel(ctx: Context, model: string, fallback: string): Promise<{ provider: string; known: boolean | undefined }> {
  // A model on somebody's computer never goes to another provider, also when this server does not know it (any more).
  if (isOwnModel(model)) return { provider: OWN_MODELS, known: true }
  const get = (ctx as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return { provider: fallback, known: undefined }
  let llm: {
    listProviders?: () => ReadonlyArray<{ id: string }>
    listModels?: (provider: string) => Promise<ReadonlyArray<{ id: string }>>
  } | undefined
  try {
    llm = get.call(ctx, 'llm') as typeof llm
  } catch {
    return { provider: fallback, known: undefined }
  }
  if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { provider: fallback, known: undefined }
  }
  const ids = llm.listProviders().map(provider => provider.id)
  const ordered = ids.includes(fallback) ? [fallback, ...ids.filter(id => id !== fallback)] : ids
  let complete = ordered.length > 0
  for (const provider of ordered) {
    let models: ReadonlyArray<{ id: string }>
    try {
      models = await llm.listModels(provider)
    } catch {
      complete = false
      continue
    }
    if (models.some(row => row.id === model)) return { provider, known: true }
  }
  return { provider: fallback, known: complete ? false : undefined }
}

/** Throws 400 `model_not_for_chat` when `model` is a decision or embedding model: those never start a chat. */
export function assertChatModel(kinds: Record<string, string>, model: string): void {
  const kind = kinds[model]
  if (kind !== undefined) throw new AgentsApiRequestError(`${model} is a ${kind} model, not a chat model. Pick a chat model for this agent.`, 400, 'model_not_for_chat')
}
