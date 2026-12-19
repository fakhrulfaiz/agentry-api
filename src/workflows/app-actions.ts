/**
 * The actions of the owner's connected apps, for the workflow `app` step: Composio's meta tools
 * called with the owner's own key, without a session or a model.
 */

import type { OwnerId } from '../auth/authenticator.ts'
import { toolkitOf } from '../composio-grants.ts'
import { callComposio, type ComposioBody } from '../connectors/composio-call.ts'
import { unwrapAnswer } from '../mount-composio-app-tools.ts'

const MAX_ACTIONS = 8
const CALL_TIMEOUT_MS = 120_000

export interface AppAction {
  slug: string
  description: string
  inputs: Array<{ name: string; type: string; required: boolean; description?: string }>
}

export interface AppActions {
  search(owner: OwnerId, app: string, query: string): Promise<AppAction[]>
  call(owner: OwnerId, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ data: unknown } | { error: string }>
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])

export function composioActions(deps: {
  key(owner: OwnerId): Promise<string | undefined>
  url: string
  call?: typeof callComposio
}): AppActions {
  async function meta(owner: OwnerId, name: string, args: unknown, signal?: AbortSignal): Promise<ComposioBody> {
    const key = await deps.key(owner)
    if (key === undefined) throw new Error('save your Composio key in Settings > Connectors first')
    const result = await (deps.call ?? callComposio)(key, deps.url, name, args, fetch, { timeoutMs: CALL_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) })
    if (!result.ok) throw new Error(result.reason === 'rejected' ? 'Composio refused the saved key' : 'Composio could not be reached')
    return result.body
  }

  return {
    async search(owner, app, query) {
      const body = await meta(owner, 'COMPOSIO_SEARCH_TOOLS', { queries: [{ use_case: `${query} (${app})` }], session: { generate_id: true } })
      const data = body.data ?? {}
      const found = (Array.isArray(data['results']) ? data['results'] : []).filter(isRecord)
        .flatMap(result => [...strings(result['primary_tool_slugs']), ...strings(result['related_tool_slugs'])])
        .filter(slug => toolkitOf(slug, [app]) !== undefined)
      const slugs = [...new Set(found)].slice(0, MAX_ACTIONS)
      const schemas: Record<string, unknown> = { ...(isRecord(data['tool_schemas']) ? data['tool_schemas'] : {}) }
      const missing = slugs.filter(slug => !isRecord(schemas[slug]))
      if (missing.length > 0) {
        const fetched = (await meta(owner, 'COMPOSIO_GET_TOOL_SCHEMAS', { tool_slugs: missing })).data?.['tool_schemas']
        Object.assign(schemas, isRecord(fetched) ? fetched : {})
      }
      return slugs.flatMap((slug) => {
        const schema = schemas[slug]
        if (!isRecord(schema)) return []
        const input = isRecord(schema['input_schema']) ? schema['input_schema'] : {}
        const required = new Set(strings(input['required']))
        return [{
          slug,
          description: String(schema['description'] ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
          inputs: Object.entries(isRecord(input['properties']) ? input['properties'] : {}).map(([name, property]) => {
            const described = isRecord(property) ? property : {}
            return {
              name,
              type: String(described['type'] ?? 'any'),
              required: required.has(name),
              ...(typeof described['description'] === 'string' ? { description: described['description'].slice(0, 200) } : {}),
            }
          }),
        }]
      })
    },

    async call(owner, tool, args, signal) {
      try {
        const body = await meta(owner, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: tool, arguments: args }], sync_response_to_workbench: false }, signal)
        return unwrapAnswer(tool, JSON.stringify(body))
      } catch (error: unknown) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}
