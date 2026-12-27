/**
 * The routes the gateways register and the paths `openapi/agentry.yaml`
 * declares must be the same set of `METHOD path` pairs.
 */

import { describe, expect, it } from 'vitest'
import { createLocalProvider } from '../src/environment/local.ts'
import { AgentsGateway } from '../src/gateway.ts'
import { SessionRegistry } from '../src/session-registry.ts'
import { openAuthenticator } from './open-auth.ts'
import { loadSpec } from './support/openapi.ts'
import { FakeSessionQuery, testGatewayOptions } from './support/fake-session-query.ts'
import { MemoryStore } from './support/memory-store.ts'
import { FEATURE_IDS, resolveFeatures, type Features } from '../src/features.ts'
import { testFeatures } from './support/features.ts'
import type { Context } from '@deepseek-ai/cordis'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete'])

/** Routes registered outside any gateway: `GET /health` and the screen-socket upgrade are mounted by the plugin entry. */
const PLUGIN_ROUTES = ['GET /health', 'GET /metrics', 'GET /v1/agents/screen-socket',
  // Answered by the gateway before it asks for a token.
  'POST /v1/agents/workflows/hooks/{workflow_id}/{token}', 'POST /v1/agents/devices/redeem', 'POST /v1/computers/link',
  'GET /v1/agents/computers/socket', 'GET /v1/agents/computers/view-socket', 'GET /v1/computers/socket']

/**
 * Convert a route pattern to OpenAPI path syntax: `:id` and `*path` become `{id}` and `{path}`.
 * @param pattern - gateway pattern relative to its prefix.
 */
function toOpenApiPath(pattern: string): string {
  return pattern.split('/').map(part => part.startsWith(':') || part.startsWith('*') ? `{${part.slice(1)}}` : part).join('/')
}

/**
 * Route sets to compare with the spec. Add the admin gateway here when
 * `AdminGateway.routeTable()` exists (prefix `/admin/v1`).
 */
function routeSets(features: Features): Array<{ prefix: string; routes: ReadonlyArray<{ method: string; pattern: string }> }> {
  const agents = new AgentsGateway(
    {} as unknown as Context,
    openAuthenticator,
    '/v1',
    new MemoryStore(),
    new SessionRegistry(),
    { ...testGatewayOptions(createLocalProvider(join(tmpdir(), 'agentry-openapi-drift')), new FakeSessionQuery()), sessionSearch: async () => undefined as never, features },
  )
  return [{ prefix: '/v1', routes: agents.routeTable() }]
}

/** Spec operations of a feature are tagged with these names. */
const FEATURE_TAGS: Record<(typeof FEATURE_IDS)[number], readonly string[]> = { bots: ['Bots', 'Rooms'] }

/** The `METHOD path` pairs the spec declares, leaving out those tagged for a feature that is off. */
function specPairs(features: Features): string[] {
  const off = new Set(FEATURE_IDS.filter(id => !features.enabled(id)).flatMap(id => FEATURE_TAGS[id]))
  const paths = loadSpec()['paths'] as Record<string, Record<string, { tags?: string[] }>>
  return Object.entries(paths)
    .flatMap(([path, item]) => Object.entries(item).filter(([key]) => HTTP_METHODS.has(key)).filter(([, op]) => !(op.tags ?? []).some(tag => off.has(tag))).map(([method]) => `${method.toUpperCase()} ${path}`))
    .sort()
}

/** Plugin routes of a feature that is off are not served either (none yet: `bots` has no plugin-level routes). */
describe.each([
  ['all features on', resolveFeatures()],
  ['bots off', resolveFeatures({ env: 'bots' })],
  ['this run\'s features', testFeatures],
])('openapi drift, %s', (_name, features) => {
  it('routes and OpenAPI paths match', () => {
    const fromRoutes = [
      ...routeSets(features).flatMap(({ prefix, routes }) => routes.map(r => `${r.method} ${prefix}${toOpenApiPath(r.pattern)}`)),
      ...PLUGIN_ROUTES,
    ].sort()
    expect(specPairs(features)).toEqual(fromRoutes)
  })
})

describe('openapi drift', () => {
  it('declares no admin paths until the admin API exists', () => {
    const paths = Object.keys(loadSpec()['paths'] as object)
    expect(paths.filter(path => path.startsWith('/admin'))).toEqual([])
  })

  it('declares bearer security, the beta header, and the error envelope', () => {
    const spec = loadSpec()
    const components = spec['components'] as Record<string, Record<string, unknown>>
    expect(components['securitySchemes']).toHaveProperty('bearerAuth')
    expect(components['parameters']).toHaveProperty('OpenAIBeta')
    expect(components['schemas']).toHaveProperty('ErrorResponse')
    expect(spec['openapi']).toMatch(/^3\.1\./)
  })
})
