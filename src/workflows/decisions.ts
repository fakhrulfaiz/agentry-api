/** A decision model (such as `typesafe/jev-*`) answers a `choice` question through OpenRouter's `/decisions` endpoint, not chat. */
import type { Choice } from './graph.ts'

const OTHER = 'other'

export interface DecisionsDeps {
  fetch: typeof fetch
  /** Where the provider is and its key; `undefined` when it has none. */
  connection(provider: string): Promise<{ baseUrl: string; apiKey: string } | undefined>
}

export interface DecisionUsage { inputTokens: number; outputTokens: number }

/**
 * Asks a decision model which of `choices` fit `state`. A catch-all option stands for "none of these".
 * @returns the branches: the winner, or every choice at or above `minProbability` when `multiple`; `else` for the
 * catch-all, a low result, a refusal or a missing answer.
 */
export async function runDecision(
  deps: DecisionsDeps,
  args: { provider: string; model: string; state: string; instructions: string; choices: Choice[]; multiple: boolean; minProbability: number; signal: AbortSignal },
): Promise<{ output: string; branches: string[]; usage?: DecisionUsage }> {
  const connection = await deps.connection(args.provider)
  if (connection === undefined) throw new Error(`${args.provider} has no address or key set up`)
  const criteria: Record<string, string> = Object.fromEntries(args.choices.map(choice => [choice.name, choice.description === '' ? choice.name : choice.description]))
  criteria[OTHER] = 'None of the other options fit.'
  const response = await deps.fetch(`${connection.baseUrl.replace(/\/+$/, '')}/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${connection.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: args.model,
      state: args.state,
      questions: { pick: { type: 'choice', ...(args.instructions === '' ? {} : { instructions: args.instructions }), criteria } },
    }),
    signal: args.signal,
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${String(response.status)}: ${text.slice(0, 300)}`)
  const body = JSON.parse(text) as { answers?: Record<string, { type?: string; choice?: string; probabilities?: Record<string, number> }>; usage?: { input_tokens?: number; output_tokens?: number } }
  const usage: DecisionUsage = { inputTokens: body.usage?.input_tokens ?? 0, outputTokens: body.usage?.output_tokens ?? 0 }
  const answer = body.answers?.['pick']
  const known = new Set(args.choices.map(choice => choice.name))
  const raw = answer?.type === 'choice' && typeof answer.choice === 'string' ? answer.choice : undefined
  const odds = (name: string): number => answer?.probabilities?.[name] ?? (name === raw ? 1 : 0)
  const winner = raw !== undefined && known.has(raw) && odds(raw) >= args.minProbability ? raw : undefined
  const names = args.multiple && answer?.probabilities !== undefined
    ? args.choices.map(choice => choice.name).filter(name => odds(name) >= args.minProbability)
    : winner === undefined ? [] : [winner]
  if (names.length === 0) return { output: raw ?? '', branches: ['else'], usage }
  return { output: names.join('\n'), branches: names, usage }
}
