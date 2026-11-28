/**
 * The one-line summary of an agent. Old agents stored it in `metadata.description`
 * or only in their instructions; new agents have a first-class `description`.
 */

/** Longest summary used on cards and in the delegation catalog. */
export const DESCRIPTION_MAX = 160

/** @param agent - any saved or built-in agent record, including legacy rows and drafts with an optional description. */
export function descriptionOf(agent: { description?: string | undefined; metadata: Record<string, string>; instructions: string | null }): string {
  const saved = agent.description?.trim()
  if (saved) return clip(saved)
  const legacy = agent.metadata.description?.trim()
  if (legacy) return clip(legacy)
  return clip((agent.instructions ?? '').split(/\r?\n/u).find(line => line.trim())?.trim() ?? '')
}

/** Cut a long line at a word boundary with an ellipsis, so a fallback never ends mid-word. */
function clip(text: string): string {
  if (text.length <= DESCRIPTION_MAX) return text
  const cut = text.slice(0, DESCRIPTION_MAX - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > DESCRIPTION_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/u, '')}…`
}
