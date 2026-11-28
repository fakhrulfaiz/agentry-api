/**
 * The one-line summary of an agent. Old agents stored it in `metadata.description`
 * or only in their instructions; new agents have a first-class `description`.
 */

/** Longest summary used on cards and in the delegation catalog. */
export const DESCRIPTION_MAX = 160

/** @param agent - any saved or built-in agent record, including legacy rows and drafts with an optional description. */
export function descriptionOf(agent: { description?: string | undefined; metadata: Record<string, string>; instructions: string | null }): string {
  const saved = agent.description?.trim()
  if (saved) return saved.slice(0, DESCRIPTION_MAX)
  const legacy = agent.metadata.description?.trim()
  if (legacy) return legacy.slice(0, DESCRIPTION_MAX)
  return (agent.instructions ?? '').split(/\r?\n/u).find(line => line.trim())?.trim().slice(0, DESCRIPTION_MAX) ?? ''
}
