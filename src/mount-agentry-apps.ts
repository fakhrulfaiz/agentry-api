/**
 * Tools for connected apps (Composio). The built-in assistant gets all of them; every other agent with apps gets
 * `apps_list` and `apps_connect` for its own apps only (`scope: 'shared'`):
 *
 * - `apps_list`: the user's connected apps and accounts. `apps_tools_search`: an app's actions with their inputs.
 *   `apps_connect`: the Connect link for an app that is not connected yet, and a watcher that tells the chat
 *   when the user has finished (`app-connect-watcher.ts`).
 * - `app_tool_create`, `app_tool_list`, `app_tool_delete`: slim wrapper tools stored per owner (`app-tools.ts`) that
 *   every agent allowed the app gets, next to the built-in Gmail and Calendar tools.
 *
 * The assistant never runs an app action itself: these tools call Composio's meta tools directly from the API with the
 * owner's key (`connectors/composio-call.ts`), so no Composio tool is mounted on its session. Creating or deleting a
 * wrapper asks the user first (the approval card); reads never ask.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  AppToolError, APP_TOOLS_MAX, parseAppToolSpec, validateApp, validateAppToolName, validateDescription,
} from './app-tools.ts'
import type { OwnerId } from './auth/authenticator.ts'
import { toolkitOf } from './composio-grants.ts'
import { catalogSlugs } from './connectors/composio-catalog.ts'
import { callComposio, type ComposioBody } from './connectors/composio-call.ts'
import { connectRequestFrom } from './connect-request.ts'
import { APP_TOOLS } from './mount-composio-app-tools.ts'
import type { Store } from './store/store.ts'
import type { AgentAppGrants } from './types.ts'
import { excerpt } from './excerpt.ts'

export const AGENTRY_APP_TOOL_NAMES = ['apps_list', 'apps_tools_search', 'apps_connect', 'app_tool_create', 'app_tool_list', 'app_tool_delete'] as const
const ASK_TOOLS = new Set<string>(['app_tool_create', 'app_tool_delete'])
const SEARCH_TOOLS_MAX = 8
/** Slug words that mean a tool only reads. */
const READ_WORDS = new Set(['GET', 'LIST', 'FETCH', 'FIND', 'SEARCH', 'READ', 'RETRIEVE', 'LOOKUP', 'QUERY', 'CHECK', 'VIEW', 'COUNT', 'DESCRIBE', 'SHOW', 'LISTS', 'GETS'])

export interface AgentryAppsDeps {
  owner: OwnerId
  store: Store
  sessionId: string
  /** The owner's Composio key, or `undefined` when none is stored. */
  key(): Promise<string | undefined>
  /** Composio's MCP endpoint. */
  url: string
  fetch?: typeof fetch
  /** Start watching an app's connection for this chat. */
  watch(app: string): void
  /** Every tool name a wrapper must not take. */
  reserved(): Promise<ReadonlySet<string>>
  /** Whether running a Composio tool writes on the user's behalf. */
  isWrite(slug: string): boolean
  /**
   * `assistant` (default): every tool, for the built-in assistant. `shared`: only `apps_list` and `apps_connect`,
   * limited to the apps `grants` allows, for every other agent. `bot`: every tool, limited to those apps.
   */
  scope?: 'assistant' | 'shared' | 'bot'
  /** The agent's app grants (`null`: any app); used in `shared` scope. */
  grants?: AgentAppGrants | null
}

/** Tools every agent gets (limited to its apps); the rest stay with the built-in assistant. */
export const SHARED_APP_TOOL_NAMES = ['apps_list', 'apps_connect'] as const

/** @returns whether grants let the agent use `app` at all. */
export function grantsAllowApp(grants: AgentAppGrants | null | undefined, app: string): boolean {
  if (grants === null || grants === undefined) return true
  const grant = grants[app]
  return grant !== undefined && !(Array.isArray(grant) && grant.length === 0)
}

type Args = Record<string, unknown>
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined)

/** A refusal the model should read, as opposed to a crash. */
class Refusal extends Error {}

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false,
})

function tool(name: string, description: string, parameters: Record<string, unknown>, run: (args: Args) => Promise<unknown>): ToolDefinition {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      try {
        return JSON.stringify(await run((args ?? {}) as Args))
      } catch (error) {
        if (error instanceof Refusal || error instanceof AppToolError) return JSON.stringify({ error: error.message })
        throw error
      }
    },
  } as ToolDefinition
}

/** First sentence of a description, shortened. */
const gist = (text: unknown): string => {
  const t = typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : ''
  const end = t.search(/[.!?](\s|$)/u)
  return (end > 0 && end < 200 ? t.slice(0, end + 1) : t).slice(0, 200)
}

/**
 * Register the app tools and their approval handler on an agent scope.
 * @param agentCtx - agent-scoped Cordis context (the built-in assistant's).
 * @param deps - the owner, store, Composio access and the watcher.
 */
export function mountAgentryAppTools(agentCtx: Context, deps: AgentryAppsDeps): void {
  const { owner, store } = deps
  const shared = deps.scope === 'shared'
  // Only the built-in assistant may work with any app; everyone else stays inside their grants.
  const limited = shared || deps.scope === 'bot'
  // Models write "google_calendar" or "Google Calendar" for Composio's "googlecalendar": match the catalog
  // ignoring case, spaces, dashes and underscores, so the connection check and the watcher use the real slug.
  const canonicalApp = async (raw: unknown): Promise<string> => {
    const squash = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/gu, '')
    const wanted = typeof raw === 'string' ? squash(raw) : ''
    const slugs = await catalogSlugs(deps.fetch)
    const found = slugs.find(slug => slug === (typeof raw === 'string' ? raw.toLowerCase() : '')) ?? slugs.find(slug => squash(slug) === wanted)
    return validateApp(found ?? raw)
  }
  // The approval rule's verb list misses some writes (UPDATES, SCHEDULE); a slug counts as a write unless it reads by name.
  const writes = (slug: string): boolean => deps.isWrite(slug) || !slug.split('_').some(word => READ_WORDS.has(word))

  /** One Composio meta-tool call; refusals read as messages for the model. */
  async function composio(name: string, args: unknown): Promise<ComposioBody> {
    const key = await deps.key()
    if (key === undefined) throw new Refusal('The user has not saved a Composio key yet. Tell them to add it in Settings > Connectors (/settings/connectors), then try again.')
    const res = await callComposio(key, deps.url, name, args, deps.fetch)
    if (!res.ok) throw new Refusal(res.reason === 'rejected' ? 'Composio refused the saved key. Tell the user to check it in Settings > Connectors.' : 'Composio could not be reached. Try again in a moment.')
    if (res.body.successful === false) throw new Refusal(`Composio: ${String(res.body.error ?? 'the call failed').slice(0, 300)}`)
    return res.body
  }

  async function accountsOf(apps: readonly string[]): Promise<Array<{ app: string; status: string; accounts: Array<{ id: string; alias: string | null; email: string | null }> }>> {
    const body = await composio('COMPOSIO_MANAGE_CONNECTIONS', { toolkits: apps.map(name => ({ name, action: 'list' })) })
    const results = record(body.data?.['results']) ?? {}
    return Object.entries(results).map(([app, value]) => {
      const entry = record(value) ?? {}
      const accounts = (Array.isArray(entry['accounts']) ? entry['accounts'] : []).map(record).filter((a): a is Record<string, unknown> => a !== undefined && a['status'] === 'active')
      return {
        app,
        status: typeof entry['status'] === 'string' ? entry['status'] : 'unknown',
        accounts: accounts.map(a => ({
          id: String(a['id'] ?? ''),
          alias: typeof a['alias'] === 'string' ? a['alias'] : null,
          email: typeof record(a['user_info'])?.['email'] === 'string' ? String(record(a['user_info'])!['email']) : null,
        })),
      }
    })
  }

  /** The Composio schemas of tools by slug, from the schema tool. */
  async function schemasOf(slugs: readonly string[]): Promise<Record<string, Record<string, unknown>>> {
    const body = await composio('COMPOSIO_GET_TOOL_SCHEMAS', { tool_slugs: slugs })
    const found = record(body.data?.['tool_schemas']) ?? {}
    return Object.fromEntries(Object.entries(found).flatMap(([slug, v]) => (record(v) ? [[slug, record(v)!]] : [])))
  }

  const slim = (slug: string, schema: Record<string, unknown>) => {
    const input = record(schema['input_schema']) ?? {}
    const props = record(input['properties']) ?? {}
    const required = Array.isArray(input['required']) ? input['required'].filter((r): r is string => typeof r === 'string') : []
    return {
      slug,
      description: gist(schema['description']),
      write: writes(slug),
      required,
      inputs: Object.entries(props).slice(0, 14).map(([name, def]) => `${name}: ${String(record(def)?.['type'] ?? 'any')}`),
    }
  }

  const tools: ToolDefinition[] = [
    tool('apps_list', 'List the apps the user has connected (Gmail, Slack, GitHub, ...) with their accounts. Pass apps to check specific app slugs only. Use it before setting up an agent that needs an app.',
      object({ apps: { type: 'array', items: { type: 'string' }, description: 'App slugs to check, such as ["gmail","slack"]. Omit to check every app Composio offers.' } }),
      async (args) => {
        const asked = Array.isArray(args.apps) ? await Promise.all(args.apps.map(a => String(a)).filter(Boolean).slice(0, 50).map(canonicalApp)) : []
        const all = asked.length > 0 ? asked : limited && deps.grants ? Object.keys(deps.grants) : await catalogSlugs(deps.fetch)
        const slugs = limited ? all.filter(app => grantsAllowApp(deps.grants, app)) : all
        const results = await accountsOf(slugs)
        const connected = results.filter(r => r.accounts.length > 0).map(({ app, accounts }) => ({ app, accounts }))
        return { connected, ...(asked.length > 0 ? { not_connected: results.filter(r => r.accounts.length === 0).map(r => r.app) } : {}) }
      }),

    tool('apps_tools_search', 'Find an app\'s actions (Composio tools) for a task, with each action\'s slug, what it does, whether it writes, and its inputs. Use the slugs for agent_create (apps) and app_tool_create.',
      object({
        app: { type: 'string', description: 'App slug, such as gmail or slack.' },
        query: { type: 'string', description: 'What to do, such as "post a message to a channel".' },
      }, ['app', 'query']),
      async (args) => {
        const app = await canonicalApp(args.app)
        const query = str(args.query)
        if (!query) throw new Refusal('query is required: say what the agent should do with the app')
        const body = await composio('COMPOSIO_SEARCH_TOOLS', { queries: [{ use_case: `${query} (${app})` }], session: { generate_id: true } })
        const data = body.data ?? {}
        const results = (Array.isArray(data['results']) ? data['results'] : []).map(record).filter((r): r is Record<string, unknown> => r !== undefined)
        const listed = results.flatMap(r => [...(Array.isArray(r['primary_tool_slugs']) ? r['primary_tool_slugs'] : []), ...(Array.isArray(r['related_tool_slugs']) ? r['related_tool_slugs'] : [])])
          .filter((s): s is string => typeof s === 'string' && toolkitOf(s, [app]) !== undefined)
        const slugs = [...new Set(listed)].slice(0, SEARCH_TOOLS_MAX)
        const known = record(data['tool_schemas']) ?? {}
        const missing = slugs.filter(s => record(known[s]) === undefined)
        const fetched = missing.length > 0 ? await schemasOf(missing) : {}
        const status = (Array.isArray(data['toolkit_connection_statuses']) ? data['toolkit_connection_statuses'] : []).map(record).find(s => s?.['toolkit'] === app)
        return {
          app,
          connected: status?.['has_active_connection'] === true,
          tools: slugs.flatMap(slug => {
            const schema = record(known[slug]) ?? fetched[slug]
            return schema ? [slim(slug, schema)] : []
          }),
          ...(slugs.length === 0 ? { note: `no ${app} actions found for that; try other words` } : {}),
        }
      }),

    tool('apps_connect', 'Ask the user to connect an app. If it is already connected this says so. Otherwise it returns a Connect link the user sees as a Connect button; after they finish, a message "App connected: <app>" arrives in this chat by itself, so do not ask them to type done. Never write the link in your reply.',
      object({ app: { type: 'string', description: 'App slug, such as gmail or slack.' } }, ['app']),
      async (args) => {
        const app = await canonicalApp(args.app)
        if (limited && !grantsAllowApp(deps.grants, app)) throw new Refusal(`this agent may not use ${app}; the user can allow it on the agent's Apps tab`)
        const [existing] = await accountsOf([app])
        if (existing && existing.accounts.length > 0) return { app, already_connected: true, accounts: existing.accounts }
        const body = await composio('COMPOSIO_MANAGE_CONNECTIONS', { toolkits: [{ name: app }] })
        const link = connectRequestFrom(JSON.stringify(body))
        if (!link) throw new Refusal(`Composio gave no Connect link for ${app}; check the app slug`)
        deps.watch(app)
        // The link and the app name sit together so the chat shows a Connect button for this app.
        return { toolkit: app, status: 'initiated', redirect_url: link.url, message: `Waiting for the user to connect ${app}. This chat is told when it is done.` }
      }),

    tool('app_tool_create', 'Save a slim tool for one app action (a Composio slug from apps_tools_search), so agents allowed that app can call it directly instead of searching. The user is asked to approve it. Keep the inputs few: put what should never change in fixed, what the model may leave out in defaults.',
      object({
        name: { type: 'string', description: 'Lowercase <app>_<action>, such as gmail_list_labels.' },
        app: { type: 'string', description: 'App slug, such as gmail.' },
        slug: { type: 'string', description: 'The Composio tool slug it runs, such as GMAIL_LIST_LABELS (from apps_tools_search).' },
        description: { type: 'string', description: 'What the tool does and when to use it, one or two sentences.' },
        inputs: { type: 'object', description: 'What the model fills in: { name: { type: "string"|"integer"|"number"|"boolean"|"string_list", description, enum? } }. At most 12.', additionalProperties: true },
        required: { type: 'array', items: { type: 'string' }, description: 'Input names the model must give.' },
        defaults: { type: 'object', description: 'Values used when the model leaves an input out, by input name.', additionalProperties: true },
        fixed: { type: 'object', description: 'Composio arguments always sent, by Composio argument name; the model cannot change them.', additionalProperties: true },
        limits: { type: 'object', description: 'Largest value of a numeric input, by input name.', additionalProperties: { type: 'number' } },
        map: { type: 'object', description: 'Input name to the Composio argument name it feeds, when they differ.', additionalProperties: { type: 'string' } },
        write: { type: 'boolean', description: 'The action changes something for the user (sends, creates, deletes). Every run then asks first. Omit to decide from the slug.' },
      }, ['name', 'app', 'slug', 'description']),
      async (args) => {
        const app = await canonicalApp(args.app)
        const slug = str(args.slug)
        if (limited && !grantsAllowApp(deps.grants, app)) throw new Refusal(`this agent may not use ${app}; the user can allow it on the agent's Apps tab`)
        if (!slug || toolkitOf(slug, [app]) === undefined) throw new Refusal(`slug must be a ${app} action such as ${app.toUpperCase()}_LIST_...; call apps_tools_search first`)
        const existing = (await store.appTools.list(owner, { limit: 100 })).data
        if (existing.length >= APP_TOOLS_MAX) throw new Refusal(`you already have ${String(APP_TOOLS_MAX)} app tools; delete one first (app_tool_delete)`)
        const reserved = new Set([...await deps.reserved(), ...APP_TOOLS.map(t => t.name), ...AGENTRY_APP_TOOL_NAMES])
        const name = validateAppToolName(args.name, app, reserved, new Set(existing.map(e => e.name)))
        const description = validateDescription(args.description)
        const spec = parseAppToolSpec(args)
        // The real schema decides: the slug must exist, every argument the tool sends must be one of its own, and its required ones must be covered.
        const schema = (await schemasOf([slug]))[slug]
        if (!schema) throw new Refusal(`Composio has no tool "${slug}"; call apps_tools_search for the slugs`)
        const input = record(schema['input_schema']) ?? {}
        const properties = record(input['properties']) ?? {}
        const sent = new Set([...Object.keys(spec.inputs).map(n => spec.map[n] ?? n), ...Object.keys(spec.fixed)])
        const unknown = [...sent].filter(n => !(n in properties))
        if (unknown.length > 0) throw new Refusal(`${slug} has no argument ${unknown.map(n => `"${n}"`).join(', ')}; its arguments are ${Object.keys(properties).join(', ')}`)
        const covered = new Set([...sent])
        const absent = (Array.isArray(input['required']) ? input['required'] : []).filter((r): r is string => typeof r === 'string' && !covered.has(r))
        if (absent.length > 0) throw new Refusal(`${slug} needs ${absent.join(', ')}: add an input, a default or a fixed value for each`)
        const now = Math.floor(Date.now() / 1000)
        const created = await store.appTools.create(owner, {
          id: `apptool_${crypto.randomUUID().replaceAll('-', '')}`,
          object: 'app_tool',
          name,
          app,
          slug,
          description,
          write: typeof args.write === 'boolean' ? args.write : writes(slug),
          spec,
          created_at: now,
          updated_at: now,
        })
        return { name: created.name, app, slug, write: created.write, note: 'Agents allowed this app have it from their next chat.' }
      }),

    tool('app_tool_list', 'List the user\'s saved app tools (name, app, the action it runs and its inputs).',
      object({ app: { type: 'string', description: 'Only this app.' } }),
      async (args) => {
        const app = str(args.app)?.toLowerCase()
        const rows = (await store.appTools.list(owner, { limit: 100 })).data.filter(r => app === undefined || r.app === app)
        return { app_tools: rows.map(r => ({ name: r.name, app: r.app, slug: r.slug, description: r.description, write: r.write, inputs: Object.keys(r.spec.inputs) })) }
      }),

    tool('app_tool_delete', 'Delete one of the user\'s saved app tools by name. The user is asked to approve it.',
      object({ name: { type: 'string', description: 'A name from app_tool_list.' } }, ['name']),
      async (args) => {
        const name = str(args.name)
        const found = (await store.appTools.list(owner, { limit: 100 })).data.find(r => r.name === name)
        if (!found) throw new Refusal(`no app tool "${String(name)}"; call app_tool_list`)
        await store.appTools.delete(owner, found.id)
        return { deleted: found.name }
      }),
  ]
  for (const definition of tools) {
    if (shared && !(SHARED_APP_TOOL_NAMES as readonly string[]).includes(definition.name)) continue
    agentCtx.tools.register(definition)
  }

  if (shared || typeof (agentCtx as { on?: unknown }).on !== 'function') return
  const approve = async (exec: { name: string; arguments: unknown }, next: () => Promise<unknown>): Promise<unknown> => {
    if (!ASK_TOOLS.has(exec.name)) return next()
    const text = approvalText(exec.name, (exec.arguments ?? {}) as Args)
    return { kind: 'ask' as const, reason: text, displayReason: { en: text } }
  }
  agentCtx.on('tools/pre-execute', approve as never)
}

/** One line naming what the call creates or removes, with its inputs and fixed values. */
function approvalText(name: string, args: Args): string {
  if (name === 'app_tool_delete') return `Delete app tool "${str(args.name) ?? ''}"`
  const inputs = Object.keys(record(args.inputs) ?? {})
  const fixed = Object.entries(record(args.fixed) ?? {}).map(([k, v]) => excerpt(`${k}=${JSON.stringify(v)}`, 60))
  const parts = [
    `runs ${str(args.slug) ?? '?'}`,
    inputs.length > 0 ? `inputs: ${inputs.join(', ')}` : 'no inputs',
    fixed.length > 0 ? `fixed: ${fixed.join(', ')}` : undefined,
    args.write === true ? 'asks before each run' : undefined,
  ].filter(Boolean)
  return excerpt(`Create app tool "${str(args.name) ?? ''}" (${str(args.app) ?? ''}): ${parts.join('; ')}`, 500)
}
