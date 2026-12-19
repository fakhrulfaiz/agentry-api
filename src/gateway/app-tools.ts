/**
 * Saved app tools (`/agents/app-tools`): list and delete the owner's wrapper tools, list an app's Composio actions,
 * and make a wrapper for one of them.
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { badRequest, json, notFound, readBody, routeParam } from '../http.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'
import { callComposio } from '../connectors/composio-call.ts'
import { appActions } from '../connectors/composio-actions-catalog.ts'
import { isWriteSlug, toolkitOf } from '../composio-grants.ts'
import { COMPOSIO_SECRET, DEFAULT_COMPOSIO_MCP_URL } from '../mount-owner-composio.ts'
import { composioActions } from '../workflows/app-actions.ts'
import { APP_TOOLS_MAX, AppToolError, buildArguments, inputProperties, parseAppToolSpec, validateApp, validateAppToolName, validateDescription, type AppToolInput, type AppToolRecord } from '../app-tools.ts'
import { APP_TOOLS } from '../mount-composio-app-tools.ts'
import { AGENTRY_APP_TOOL_NAMES } from '../mount-agentry-apps.ts'

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const INPUTS_MAX = 12
const READ_WORDS = new Set(['GET', 'LIST', 'FETCH', 'FIND', 'SEARCH', 'READ', 'RETRIEVE', 'LOOKUP', 'QUERY', 'CHECK', 'VIEW', 'COUNT', 'DESCRIBE', 'SHOW', 'LISTS', 'GETS'])

/** The wrapper input for one property of a Composio input schema, or undefined when it is not a simple value. */
function inputOf(property: unknown): AppToolInput | undefined {
  if (!isRecord(property)) return undefined
  const variants = Array.isArray(property['anyOf']) ? property['anyOf'].filter(isRecord).filter(v => v['type'] !== 'null') : [property]
  const schema = variants.length === 1 ? variants[0]! : undefined
  if (schema === undefined) return undefined
  const description = typeof property['description'] === 'string' ? { description: property['description'] } : {}
  const type = schema['type']
  if (type === 'string' || type === 'integer' || type === 'number' || type === 'boolean') return { type, ...description }
  if (type === 'array' && isRecord(schema['items']) && schema['items']['type'] === 'string') return { type: 'string_list', ...description }
  return undefined
}

/**
 * The inputs of a wrapper made from a Composio input schema: every required argument, then optional simple ones while
 * there is room.
 * @throws AppToolError when a required argument is not a simple value.
 */
function specFrom(slug: string, schema: Record<string, unknown>): ReturnType<typeof parseAppToolSpec> {
  const properties = isRecord(schema['properties']) ? schema['properties'] : {}
  const required = Array.isArray(schema['required']) ? schema['required'].filter((v): v is string => typeof v === 'string') : []
  const inputs: Record<string, AppToolInput> = {}
  for (const name of required) {
    const input = inputOf(properties[name])
    if (input === undefined) throw new AppToolError(`${slug} needs "${name}", which is too complex for an app tool. Ask Agentry in a chat to make this one.`)
    inputs[name] = input
  }
  for (const [name, property] of Object.entries(properties)) {
    if (Object.keys(inputs).length >= INPUTS_MAX) break
    const input = inputOf(property)
    if (input !== undefined && !(name in inputs) && name !== 'account') inputs[name] = input
  }
  return parseAppToolSpec({ inputs, required })
}

function entry(r: AppToolRecord): Record<string, unknown> {
  return { id: r.id, name: r.name, app: r.app, slug: r.slug, description: r.description, inputs: Object.keys(r.spec.inputs), parameters: { type: 'object', properties: inputProperties(r.spec), required: r.spec.required }, write: r.write, created_at: r.created_at }
}

/** Owner-scoped routes for saved app tools. */
export class AppToolRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'store' | 'ownerSecrets' | 'composio'>) {}

  /** A Composio action's input schema, read with the owner's key. */
  private async inputSchema(owner: OwnerId, slug: string): Promise<{ schema: Record<string, unknown>; description: string }> {
    const key = await this.host.ownerSecrets.get(owner, COMPOSIO_SECRET)
    if (!key) throw new AppToolError('Save your connector key in Plugins → Connectors first.')
    const result = await callComposio(key, this.host.composio.mcpUrl ?? DEFAULT_COMPOSIO_MCP_URL, 'COMPOSIO_GET_TOOL_SCHEMAS', { tool_slugs: [slug] })
    if (!result.ok) throw new AppToolError(result.reason === 'rejected' ? 'Composio refused the saved key.' : 'Composio could not be reached. Try again.')
    const schemas = result.body.data?.['tool_schemas']
    const found = isRecord(schemas) ? schemas[slug] : undefined
    if (!isRecord(found) || !isRecord(found['input_schema'])) throw new AppToolError(`Composio has no tool "${slug}".`)
    return { schema: found['input_schema'], description: typeof found['description'] === 'string' ? found['description'] : '' }
  }

  async listAppTools(res: ServerResponse, owner: OwnerId): Promise<void> {
    const page = await this.host.store.appTools.list(owner, { limit: 100 })
    json(res, 200, { object: 'list', data: page.data.map(entry) })
  }

  async deleteAppTool(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'app_tool_id')
    if (!(await this.host.store.appTools.delete(owner, id))) {
      notFound(res, `App tool "${id}" not found`)
      return
    }
    json(res, 200, { id, object: 'app_tool.deleted', deleted: true })
  }

  /**
   * `POST /agents/app-tools/{id}/run` `{ arguments }`: run a saved app tool once, as the owner. The request is the
   * owner's own decision to run it, so a writing tool does not ask again.
   */
  async run(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'app_tool_id')
    const tool = await this.host.store.appTools.get(owner, id)
    if (tool === undefined) {
      notFound(res, `App tool "${id}" not found`)
      return
    }
    const given = (await readBody(req))['arguments'] ?? {}
    if (!isRecord(given)) {
      badRequest(res, 'arguments must be an object')
      return
    }
    let args: Record<string, unknown>
    try {
      args = buildArguments(tool.spec, given)
    } catch (e) {
      if (!(e instanceof AppToolError)) throw e
      json(res, 200, { ok: false, error: { message: e.message } })
      return
    }
    const actions = composioActions({ key: o => this.host.ownerSecrets.get(o, COMPOSIO_SECRET), url: this.host.composio.mcpUrl ?? DEFAULT_COMPOSIO_MCP_URL })
    const answer = await actions.call(owner, tool.slug, args, AbortSignal.timeout(120_000))
    json(res, 200, 'error' in answer ? { ok: false, error: { message: answer.error } } : { ok: true, result: answer.data })
  }

  /** Whether an app tool for this action asks first. Decided here: a caller cannot make a writing tool silent. */
  private writes(slug: string): boolean {
    return isWriteSlug(slug, new Set(this.host.composio.approvalVerbs), new Set(this.host.composio.approvalSlugs)) || !slug.split('_').some(word => READ_WORDS.has(word))
  }

  /** `GET /agents/app-tools/actions?app=gmail`: every action Composio lists for the app. */
  async actions(res: ServerResponse, url: URL): Promise<void> {
    let app: string
    try {
      app = validateApp(url.searchParams.get('app'))
    } catch {
      badRequest(res, 'app must be an app slug such as gmail')
      return
    }
    const actions = await appActions(app)
    if (actions === undefined) {
      json(res, 502, { error: { message: 'The tool list for this app could not be loaded.', type: 'server_error' } })
      return
    }
    json(res, 200, { object: 'list', app, data: actions.map(action => ({ ...action, write: this.writes(action.slug) })) })
  }

  /** `POST /agents/app-tools` `{ app, slug }`: a wrapper tool for one Composio action, its inputs read from the action's schema. */
  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    try {
      const body = await readBody(req)
      const app = validateApp(body['app'])
      const slug = body['slug']
      if (typeof slug !== 'string' || !/^[A-Z0-9_]+$/u.test(slug) || toolkitOf(slug, [app]) === undefined) {
        badRequest(res, `slug must be a ${app} action`)
        return
      }
      const existing = (await this.host.store.appTools.list(owner, { limit: 100 })).data
      const same = existing.find(tool => tool.slug === slug)
      if (same !== undefined) {
        badRequest(res, `You already have this as "${same.name}".`)
        return
      }
      if (existing.length >= APP_TOOLS_MAX) {
        badRequest(res, `You already have ${String(APP_TOOLS_MAX)} app tools. Delete one first.`)
        return
      }
      const prefix = app.replaceAll('-', '_')
      const action = slug.toLowerCase().split('_').filter(Boolean).join('_').replace(new RegExp(`^${prefix}_`, 'u'), '')
      const reserved = new Set<string>([...APP_TOOLS.map(t => t.name), ...AGENTRY_APP_TOOL_NAMES])
      let name = `${prefix}_${action}`.slice(0, 64).replace(/_+$/u, '')
      if (reserved.has(name) || existing.some(tool => tool.name === name)) name = `${name.slice(0, 59)}_tool`
      validateAppToolName(name, app, reserved, new Set(existing.map(e => e.name)))
      const { schema, description } = await this.inputSchema(owner, slug)
      const spec = specFrom(slug, schema)
      const now = Math.floor(Date.now() / 1000)
      const created = await this.host.store.appTools.create(owner, {
        id: `appt_${randomUUID().replaceAll('-', '')}`,
        object: 'app_tool',
        name,
        app,
        slug,
        description: validateDescription(description.replace(/\s+/gu, ' ').trim() || slug),
        write: this.writes(slug),
        spec,
        created_at: now,
        updated_at: now,
      })
      json(res, 200, entry(created))
    } catch (e) {
      if (e instanceof AppToolError) {
        badRequest(res, e.message)
        return
      }
      throw e
    }
  }
}
