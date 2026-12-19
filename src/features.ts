/** Optional areas of Agentry that an operator can switch off by configuration. */

/** Every feature id. Closed on purpose: an unknown id in config or the environment fails startup. */
export const FEATURE_IDS = ['bots'] as const

export type FeatureId = (typeof FEATURE_IDS)[number]

/** A feature id that is not in `FEATURE_IDS`, found in `features` config or `AGENTRY_FEATURES_DISABLE`. */
export class FeatureConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FeatureConfigError'
  }
}

/** Which features are on, resolved once at startup and injected where needed. */
export interface Features {
  enabled(id: FeatureId): boolean
  list(): Record<FeatureId, { enabled: boolean }>
}

function isFeatureId(id: string): id is FeatureId {
  return (FEATURE_IDS as readonly string[]).includes(id)
}

/**
 * Work out which features are on. Everything is on unless config turns it off; the environment list wins over config.
 * @param input.config - the `features` config block (`{ bots: false }`).
 * @param input.env - raw `AGENTRY_FEATURES_DISABLE`, a comma-separated list of ids.
 * @throws FeatureConfigError for an id that is not in `FEATURE_IDS`.
 */
export function resolveFeatures(input: { config?: Partial<Record<FeatureId, boolean>> | null | undefined; env?: string | undefined } = {}): Features {
  const state = Object.fromEntries(FEATURE_IDS.map(id => [id, true])) as Record<FeatureId, boolean>
  for (const [id, value] of Object.entries(input.config ?? {})) {
    if (!isFeatureId(id)) throw new FeatureConfigError(`unknown feature "${id}" in config "features" (known: ${FEATURE_IDS.join(', ')})`)
    if (typeof value !== 'boolean') throw new FeatureConfigError(`config "features.${id}" must be true or false`)
    state[id] = value
  }
  for (const raw of (input.env ?? '').split(',')) {
    const id = raw.trim()
    if (id === '') continue
    if (!isFeatureId(id)) throw new FeatureConfigError(`unknown feature "${id}" in AGENTRY_FEATURES_DISABLE (known: ${FEATURE_IDS.join(', ')})`)
    state[id] = false
  }
  return {
    enabled: id => state[id],
    list: () => Object.fromEntries(FEATURE_IDS.map(id => [id, { enabled: state[id] }])) as Record<FeatureId, { enabled: boolean }>,
  }
}

/** Every feature on: the default for a gateway built without a `Features` object. */
export const ALL_FEATURES: Features = resolveFeatures()
