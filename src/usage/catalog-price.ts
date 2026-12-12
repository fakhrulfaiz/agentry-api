/**
 * Model prices from the DSH model catalog (pi-ai, shipped with the host). Read through a dynamic import so the
 * API still starts, and prices stay "none", when a host does not ship it.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** USD per million tokens. */
export interface CatalogPriceRow {
  input: number
  output: number
  cachedInput: number
}

/** Price of a model, or `undefined` when the catalog has none (or lists it as free). */
export type CatalogPrice = (provider: string, model: string) => CatalogPriceRow | undefined

interface CatalogModule {
  getBuiltinProviders(): string[]
  getBuiltinModels(provider: string): Array<{ id: string; cost?: { input: number; output: number; cacheRead: number } }>
}

/**
 * pi-ai is DSH's dependency, not ours, and it only allows `import`, so a bare import from this package fails when the
 * API runs as a DSH plugin. Fall back to the copy next to DSH's own pi-ai package (`DSH_ROOT`, else the working
 * directory, which is where DSH runs).
 */
async function importCatalog(): Promise<CatalogModule | undefined> {
  const specifier = '@earendil-works/pi-ai/providers/all'
  try {
    return await import(/* @vite-ignore */ specifier) as CatalogModule
  } catch { /* try DSH's copy */ }
  const roots = [process.env.DSH_ROOT, process.cwd()].filter((root): root is string => typeof root === 'string' && root !== '')
  for (const root of roots) {
    const file = join(root, 'packages/llm/llm-pi-ai/node_modules/@earendil-works/pi-ai/dist/providers/all.js')
    if (!existsSync(file)) continue
    try {
      return await import(/* @vite-ignore */ pathToFileURL(file).href) as CatalogModule
    } catch { /* next root */ }
  }
  return undefined
}

/** @returns the catalog price lookup, or `undefined` when the catalog cannot be loaded. */
export async function loadCatalogPrice(): Promise<CatalogPrice | undefined> {
  const catalog = await importCatalog()
  if (catalog === undefined) return undefined
  const providers = catalog.getBuiltinProviders()
  const lookup = (provider: string, model: string): CatalogPriceRow | undefined => {
    const cost = catalog.getBuiltinModels(provider).find(row => row.id === model)?.cost
    // A catalog entry priced at zero is a missing price, not a free model.
    if (cost === undefined || (cost.input <= 0 && cost.output <= 0)) return undefined
    return { input: cost.input, output: cost.output, cachedInput: cost.cacheRead > 0 ? cost.cacheRead : cost.input }
  }
  return (provider, model) => {
    if (providers.includes(provider)) {
      const found = lookup(provider, model)
      if (found !== undefined) return found
    }
    for (const other of providers) {
      const found = lookup(other, model)
      if (found !== undefined) return found
    }
    return undefined
  }
}
