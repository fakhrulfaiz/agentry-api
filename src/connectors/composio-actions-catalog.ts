/**
 * The actions one Composio app offers, for browsing them before making an app tool. Composio's consumer key can only
 * search, so the list is read from Composio's public docs page of the app (no key) and kept for a day.
 */

const PAGE_URL = (app: string): string => `https://docs.composio.dev/toolkits/${app}.md`
const TTL_MS = 24 * 60 * 60 * 1000
const CACHE_MAX = 50

export interface CatalogAction {
  slug: string
  title: string
  description: string
}

const cached = new Map<string, { at: number; actions: CatalogAction[] }>()

/** @returns the actions listed under `## Tools` of an app's docs page. */
export function parseToolkitPage(markdown: string): CatalogAction[] {
  const tools = markdown.split(/^## Tools[ \t]*$/mu)[1]?.split(/^## /mu)[0] ?? ''
  return tools.split(/^### /mu).slice(1).flatMap((section) => {
    const found = /^([^\n]+)\n+\*\*Slug:\*\* `([A-Z0-9_]+)`\s*([\s\S]*?)(?=^#### |$(?![\s\S]))/mu.exec(section)
    if (found === null) return []
    return [{ title: found[1]!.trim(), slug: found[2]!, description: found[3]!.replace(/\s+/gu, ' ').trim().slice(0, 300) }]
  })
}

/**
 * @param app - a validated app slug.
 * @param fetchImpl - replaceable for tests.
 * @returns the app's actions, or `undefined` when Composio publishes no list for it or cannot be reached.
 */
export async function appActions(app: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<CatalogAction[] | undefined> {
  const hit = cached.get(app)
  if (hit !== undefined && now() - hit.at < TTL_MS) return hit.actions
  try {
    const res = await fetchImpl(PAGE_URL(app), { signal: AbortSignal.timeout(20_000) })
    if (!res.ok) return hit?.actions
    const actions = parseToolkitPage(await res.text())
    if (actions.length === 0) return hit?.actions
    if (cached.size >= CACHE_MAX) cached.delete(cached.keys().next().value!)
    cached.set(app, { at: now(), actions })
    return actions
  } catch {
    return hit?.actions
  }
}
