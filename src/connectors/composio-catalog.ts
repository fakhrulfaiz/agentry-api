/**
 * The app slugs Composio offers, for asking which of them the owner has connected (`COMPOSIO_MANAGE_CONNECTIONS`
 * wants named toolkits). Read from Composio's public catalog and kept for a day; a short built-in list stands in
 * when it cannot be read.
 */
const CATALOG_URL = 'https://docs.composio.dev/data/toolkits-list.json'
const TTL_MS = 24 * 60 * 60 * 1000
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const FALLBACK = ['gmail', 'googlecalendar', 'googledrive', 'googlesheets', 'googledocs', 'github', 'slack', 'notion', 'linear', 'jira', 'outlook', 'discord', 'trello', 'asana', 'hubspot', 'salesforce', 'stripe', 'twitter', 'dropbox', 'airtable']

let cached: { at: number; slugs: string[] } | undefined

/**
 * @param fetchImpl - replaceable for tests.
 * @param now - clock, replaceable for tests.
 * @returns the catalog's app slugs (lowercase), or the built-in list when the catalog cannot be read.
 */
export async function catalogSlugs(fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<string[]> {
  if (cached !== undefined && now() - cached.at < TTL_MS) return cached.slugs
  try {
    const res = await fetchImpl(CATALOG_URL, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) throw new Error(`catalog ${String(res.status)}`)
    const rows: unknown = await res.json()
    const slugs = Array.isArray(rows)
      ? [...new Set(rows.map(row => (row as { slug?: unknown } | null)?.slug).filter((s): s is string => typeof s === 'string').map(s => s.toLowerCase()).filter(s => SLUG.test(s)))]
      : []
    if (slugs.length === 0) throw new Error('catalog has no rows')
    cached = { at: now(), slugs }
    return slugs
  } catch {
    return FALLBACK
  }
}
