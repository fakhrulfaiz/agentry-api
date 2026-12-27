/**
 * Model-facing tools for the rest of Agentry, so an agent can set things up for the user:
 *
 * - Projects: `project_list`, `project_create`, `project_update`, `chat_move_to_project`.
 * - The agent Library: `library_search` (built-ins and the owner's sources), `library_add` (saves an agent from
 *   one entry, named like the web app's Add: "Name (Source)" when the name is taken).
 * - Environments: `environment_list` (every named environment with its live state). Templates, creating and
 *   starting sandboxes are the `sandbox_*` tools; saved agents are the `agent_*` tools; schedules `schedule_*`.
 *
 * Registered on each session's agent scope before the `host_tools` mask, so an agent's mask can hide them.
 * Every call is scoped to the session owner and goes through the same helpers as the HTTP routes
 * (`projects.ts`, `agent-service.ts`, the Library). Creating or changing anything asks the user first
 * (`tools/pre-execute` answers `ask`, which the approval bridge turns into an approval card); reads never ask.
 */
import type { WireLimits } from '@agentry/sandbox/client'
import { softLimits } from './sandbox-limits.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { AgentInputError, createSavedAgent } from './agent-service.ts'
import { getSavedAgent, listSavedAgents } from './agent-kind.ts'
import { createBlankBot, listBots, updateBotProfile } from './bot-records.ts'
import { createDepartment, deleteDepartment, listDepartments, renameDepartment } from './bot-departments.ts'
import type { ImportCandidate } from './agent-import/fetch.ts'
import type { BuiltinLibraryItem } from './agent-import/builtin-library.ts'
import { nameForAdd, refOf } from './agent-import/builtin-library.ts'
import { ImportError, titleFromSlug, type AgentDraft } from './agent-import/parse.ts'
import type { OwnerId } from './auth/authenticator.ts'
import { clampGrants } from './composio-grants.ts'
import type { SdkEnvironment } from './environment/environment-compat.ts'
import type { EnvironmentRecord } from './environment-types.ts'
import { AgentsApiRequestError } from './errors.ts'
import { createProject, parseProjectInput, updateProject } from './projects.ts'
import { builtinTemplate } from './environment/builtin-templates.ts'
import { BROWSER_SANDBOX_IMAGE } from './environment/browser-image.ts'
import { descriptionOf } from './agent-description.ts'
import type { LibrarySource, Store } from './store/store.ts'
import type { AgentAppGrants, CreateAgentParams, OAIProject } from './types.ts'

export interface AgentryToolsDeps {
  owner: OwnerId
  store: Store
  /** This chat; `chat_move_to_project` moves it when no `session_id` is given. */
  sessionId: string
  /** Delegated children have no parent session to move; the tool is left out. */
  omitChatTool?: boolean
  /** The model an added agent gets (this chat's model). */
  defaultModel: string
  /** The calling agent's app grants; added agents never get more. Absent or `null`: unrestricted. */
  callerGrants?: AgentAppGrants | null
  /** Built-in agent ids a project may name besides the owner's saved agents. */
  builtinAgentIds?: ReadonlySet<string>
  library: {
    /** The built-in Library. */
    builtin(): Promise<BuiltinLibraryItem[]>
    /** The owner's sources and their agent files; a source that cannot be read has `error`. */
    sources(owner: OwnerId): Promise<Array<{ source: LibrarySource; candidates: ImportCandidate[]; error?: string }>>
    /** A source file's agent draft (fetched and parsed like `POST /agents/import`). */
    draft(url: string): Promise<AgentDraft>
  }
  /** The wire form of an environment, with its live state. */
  describe(record: EnvironmentRecord): Promise<SdkEnvironment>
  /** The owner's sandbox limits and usage; absent when no sandbox service is configured. */
  sandboxLimits?: () => Promise<WireLimits | undefined>
  /**
   * Move one of the owner's chats into a project (`null`: out of any), like `POST /agents/sessions/{id}`.
   * @returns false when the owner has no such chat.
   * @throws AgentsApiRequestError for a missing or archived project.
   */
  moveChat(sessionId: string, projectId: string | null): Promise<boolean>
  /** Also ask before `schedule_create` and `schedule_edit` (DSH's own tools never ask); on for the built-in assistant. */
  askSchedules?: boolean
}

export const AGENTRY_TOOL_NAMES = ['project_list', 'project_create', 'project_update', 'chat_move_to_project', 'library_search', 'library_add', 'environment_list', 'bot_new', 'bot_list', 'bot_department_list', 'bot_department_create', 'bot_department_rename', 'bot_department_delete', 'bot_move', 'bot_set_presence'] as const
const ASK_TOOLS = new Set<string>(['project_create', 'project_update', 'chat_move_to_project', 'library_add', 'bot_new', 'bot_department_create', 'bot_department_rename', 'bot_department_delete', 'bot_move', 'bot_set_presence'])
const SCHEDULE_ASK_TOOLS = new Set<string>(['schedule_create', 'schedule_edit'])
const SEARCH_MAX = 30

type Args = Record<string, unknown>
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

/** A refusal the model should read (unknown id, bad input), as opposed to a crash. */
class ToolRefusal extends Error {}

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
        if (error instanceof ToolRefusal || error instanceof AgentInputError || error instanceof AgentsApiRequestError || error instanceof ImportError) {
          return JSON.stringify({ error: error.message })
        }
        throw error
      }
    },
  } as ToolDefinition
}

const projectSummary = (p: OAIProject) => {
  const env = p.environment as { environment_id?: unknown; directory?: unknown } | null
  return {
    id: p.id,
    name: p.name,
    status: p.status,
    pinned: p.pinned,
    agent_id: p.agent_id,
    environment_id: typeof env?.environment_id === 'string' ? env.environment_id : null,
    directory: typeof env?.directory === 'string' ? env.directory : null,
    ...(p.instructions ? { instructions: p.instructions } : {}),
    link: `/?project=${p.id}`,
  }
}

/** How many words of `query` appear in the item's name, slug or description (case-insensitive). */
function score(query: string, ...fields: string[]): number {
  const text = fields.join(' ').toLowerCase()
  return query.toLowerCase().split(/\s+/u).filter(Boolean).filter(word => text.includes(word)).length
}

/**
 * Register the Agentry tools and their approval handler on an agent scope.
 * @param agentCtx - agent-scoped Cordis context from `agents.create` setup.
 * @param deps - the session owner, store and the shared helpers.
 */
export function mountAgentryTools(agentCtx: Context, deps: AgentryToolsDeps): void {
  const { owner, store } = deps

  async function environmentRecord(id: unknown): Promise<EnvironmentRecord> {
    const record = typeof id === 'string' ? await store.environments.get(owner, id) : undefined
    if (!record) throw new ToolRefusal(`no environment "${String(id)}"; call environment_list for the user's environments`)
    return record
  }

  async function checkAgent(id: string): Promise<void> {
    if (deps.builtinAgentIds?.has(id)) return
    if (!await getSavedAgent(store, owner, id)) throw new ToolRefusal(`no agent "${id}"; call agent_list for the user's agents`)
  }

  async function project(id: unknown): Promise<OAIProject> {
    const found = typeof id === 'string' ? await store.projects.get(owner, id) : undefined
    if (!found) throw new ToolRefusal(`no project "${String(id)}"; call project_list for the user's projects`)
    return found
  }

  /** The project body fields a create or update call sets; `existing` keeps the environment for a folder-only change. */
  async function projectBody(args: Args, existing?: OAIProject): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = {}
    if (args.name !== undefined) body.name = args.name
    if (args.pinned !== undefined) body.pinned = args.pinned
    if (args.instructions !== undefined) body.instructions = args.instructions
    if (args.agent_id === null) body.agent_id = null
    else if (str(args.agent_id)) {
      await checkAgent(str(args.agent_id)!)
      body.agent_id = str(args.agent_id)
    }
    const current = existing?.environment as { environment_id?: string; directory?: string } | null | undefined
    const environmentId = args.environment_id === null ? null : str(args.environment_id) ?? current?.environment_id
    if (args.environment_id === null) {
      body.environment = null
    } else if (args.environment_id !== undefined || args.directory !== undefined) {
      if (environmentId === undefined) throw new ToolRefusal('a folder needs an environment; give environment_id too')
      await environmentRecord(environmentId)
      const directory = args.directory === null ? undefined : str(args.directory) ?? (args.environment_id === undefined ? current?.directory : undefined)
      body.environment = { type: 'sandbox', environment_id: environmentId, ...(directory ? { directory } : {}) }
    }
    return body
  }

  async function allEnvironments(): Promise<EnvironmentRecord[]> {
    const out: EnvironmentRecord[] = []
    let after: string | undefined
    for (let page = 0; page < 10; page += 1) {
      const res = await store.environments.list(owner, { limit: 100, ...(after ? { after } : {}) })
      out.push(...res.data)
      if (!res.has_more || !res.last_id) break
      after = res.last_id
    }
    return out
  }

  async function savedNames(): Promise<string[]> {
    return (await listSavedAgents(store, owner, { limit: 100 })).data.map(a => a.name ?? '')
  }

  const projectFields = {
    agent_id: { type: ['string', 'null'], description: 'Agent new chats in the project use: an id from agent_list, library_add or agent_create. null clears it (the default agent).' },
    environment_id: { type: ['string', 'null'], description: 'Environment new chats in the project run in: an id from environment_list or sandbox_create. null clears it (this server).' },
    directory: { type: ['string', 'null'], description: 'The project\'s own folder inside the sandbox\'s workspace, a relative path such as "recipe-site"; one sandbox holds many projects, each in its folder. Created when the first chat starts. Needs a sandbox environment_id.' },
    pinned: { type: 'boolean', description: 'Pin the project at the top of the sidebar.' },
    instructions: { type: ['string', 'null'], maxLength: 20000, description: 'What every chat in the project is told, in the user\'s words. Replaces what is there (project_list shows it); null clears it.' },
  }

  /**
   * What a sandbox already has, in plain words, so the assistant can pick one that fits before installing anything:
   * its template's name and software, the browser image's Chromium, and no internet.
   */
  const setupOf = async (record: EnvironmentRecord, templateId: string | undefined): Promise<{ template?: string; has?: string }> => {
    const template = templateId === undefined ? undefined : builtinTemplate(templateId) ?? await deps.store.templates.get(deps.owner, templateId).catch(() => undefined)
    const image = (record.provider_metadata['image'] as string | undefined) ?? template?.config.image
    const parts: string[] = []
    if (image === BROWSER_SANDBOX_IMAGE) parts.push('Chromium web browser with its system libraries and Playwright for Node (Python Playwright: pip install playwright, reuses this Chromium)')
    else if (image && !image.includes('agentry-sandbox:')) parts.push(`image ${image}`)
    const packages = template?.config.packages
    const list = Array.isArray(packages) ? packages : [...(packages?.python ?? []), ...(packages?.npm ?? []), ...(packages?.system ?? [])]
    if (list.length > 0) parts.push(list.slice(0, 12).join(', '))
    if (template?.config.network?.access === 'disabled') parts.push('no internet')
    return {
      ...(template?.name ? { template: template.name } : {}),
      ...(parts.length > 0 ? { has: parts.join('; ') } : {}),
    }
  }

  const tools: ToolDefinition[] = [
    tool('project_list', 'List the user\'s projects (active ones unless status says otherwise), with each project\'s agent, environment, folder and link.',
      object({ status: { type: 'string', enum: ['active', 'archived', 'all'] } }),
      async (args) => {
        const status = args.status === 'archived' || args.status === 'all' ? args.status : 'active'
        const page = await store.projects.list({ owner, status, limit: 100 })
        return { projects: page.data.map(p => projectSummary({ ...p, instructions: p.instructions && p.instructions.length > 2000 ? `${p.instructions.slice(0, 2000)}… (cut here; the project's page has the rest)` : p.instructions ?? null })), has_more: page.has_more }
      }),

    tool('project_create', 'Create a project: a named group of chats with a default agent, environment and starting folder. The user is asked to approve it. Propose it and get the user\'s yes before calling this.',
      object({ name: { type: 'string', minLength: 1, maxLength: 80 }, ...projectFields }, ['name']),
      async (args) => {
        const parsed = parseProjectInput(await projectBody(args), false)
        if ('error' in parsed) throw new ToolRefusal(parsed.error)
        return projectSummary(await createProject(store, owner, parsed.value))
      }),

    tool('project_update', 'Change a project\'s name, instructions, agent, environment, folder or pin. The user is asked to approve it. Send only the fields that change.',
      object({ id: { type: 'string', description: 'A project id from project_list.' }, name: { type: 'string', minLength: 1, maxLength: 80 }, ...projectFields }, ['id']),
      async (args) => {
        const existing = await project(args.id)
        const parsed = parseProjectInput(await projectBody(args, existing), true)
        if ('error' in parsed) throw new ToolRefusal(parsed.error)
        const updated = await updateProject(store, owner, existing, parsed.value)
        if (!updated) throw new ToolRefusal(`no project "${existing.id}"`)
        return projectSummary(updated)
      }),

    tool('chat_move_to_project', 'Move a chat into a project (or out of any with project_id null). Moves this chat unless session_id names another of the user\'s chats. The user is asked to approve it. The chat keeps its agent and environment.',
      object({
        project_id: { type: ['string', 'null'], description: 'A project id from project_list or project_create; null takes the chat out of its project.' },
        session_id: { type: 'string', description: 'Another chat\'s id. Omit for this chat.' },
      }, ['project_id']),
      async (args) => {
        const sessionId = str(args.session_id) ?? deps.sessionId
        const projectId = args.project_id === null ? null : str(args.project_id)
        if (projectId === undefined) throw new ToolRefusal('project_id is required (null to take the chat out of its project)')
        if (projectId !== null) await project(projectId)
        if (!await deps.moveChat(sessionId, projectId)) throw new ToolRefusal(`no chat "${sessionId}"`)
        return { session_id: sessionId, project_id: projectId, ...(projectId ? { link: `/?project=${projectId}` } : {}) }
      }),

    tool('library_search', 'Search the agent Library: Agentry\'s built-in agents (a planner, code reviewers, a marketing agent, ...) and the user\'s own Library sources. Returns each entry\'s ref for library_add. Omit query to list everything.',
      object({ query: { type: 'string', description: 'Words to match in the name or description, such as "frontend" or "review".' } }),
      async (args) => {
        const query = str(args.query) ?? ''
        const added = new Set((await listSavedAgents(store, owner, { limit: 100 })).data.map(a => a.metadata?.['library_ref']).filter(Boolean))
        const builtin = (await deps.library.builtin()).map(i => ({ ref: i.ref, name: i.name, source: i.source, description: i.description, slug: i.slug }))
        const sources = await deps.library.sources(owner)
        const remote = sources.flatMap(({ source, candidates }) => candidates.map(c => ({ ref: refOf(source.label, c.url), name: titleFromSlug(c.name), source: source.label, description: c.description, slug: c.name })))
        // Best matches first: entries matching more of the words, then Library order.
        const hits = query === ''
          ? [...builtin, ...remote]
          : [...builtin, ...remote].map(i => ({ i, n: score(query, i.name, i.slug, i.description) })).filter(x => x.n > 0).sort((a, b) => b.n - a.n).map(x => x.i)
        return {
          agents: hits.slice(0, SEARCH_MAX).map(({ slug: _slug, ...i }) => ({ ...i, description: i.description.slice(0, 200), ...(added.has(i.ref) ? { already_added: true } : {}) })),
          ...(hits.length > SEARCH_MAX ? { more: hits.length - SEARCH_MAX } : {}),
          ...(sources.some(s => s.error) ? { unreadable_sources: sources.filter(s => s.error).map(s => s.source.label) } : {}),
        }
      }),

    tool('bot_new', 'Create a bot: a contact the user chats with in Bot mode. Without instructions it asks the user what it should do and sets itself up. The user is asked to approve it.',
      object({
        name: { type: 'string', minLength: 1, maxLength: 80, description: 'Omit to pick one.' },
        description: { type: 'string', maxLength: 200, description: 'One line on its job.' },
        instructions: { type: 'string', description: 'How it does its job. Omit to let it set itself up in its own chat.' },
      }),
      async (args) => {
        const name = str(args.name); const description = str(args.description); const instructions = str(args.instructions)
        const bot = await createBlankBot(store, owner, {
          model: deps.defaultModel,
          ...(name ? { name } : {}), ...(description ? { description } : {}), ...(instructions ? { instructions } : {}),
        })
        return { id: bot.id, name: bot.name, link: `/bots/${bot.id}` }
      }),
    tool('bot_list', 'List the user\'s bots with their department and presence. Agentry is the crowned bot. Bots are not shown by agent_list.', object({}), async () => {
      const departments = new Map((await listDepartments(store, owner)).map(row => [row.id, row.name]))
      return { bots: (await listBots(store, owner)).map(bot => ({ id: bot.id, name: bot.name, handle: bot.handle, department_id: bot.department_id ?? null, department: departments.get(bot.department_id ?? '') ?? null, presence: bot.presence, crowned: bot.id === 'agentry_bot' })) }
    }),
    tool('bot_department_list', 'List the user\'s bot departments (folders, not walls).', object({}), async () => ({
      departments: (await listDepartments(store, owner)).map(row => ({ id: row.id, name: row.name })),
    })),
    tool('bot_department_create', 'Create a bot department. The user is asked to approve it.', object({ name: { type: 'string', minLength: 1, maxLength: 60 } }, ['name']),
      async (args) => { const row = await createDepartment(store, owner, args.name); return { id: row.id, name: row.name } }),
    tool('bot_department_rename', 'Rename a bot department. The user is asked to approve it.', object({ id: { type: 'string' }, name: { type: 'string', minLength: 1, maxLength: 60 } }, ['id', 'name']),
      async (args) => {
        const row = await renameDepartment(store, owner, str(args.id) ?? '', args.name)
        if (row === undefined) throw new ToolRefusal('no such department; call bot_department_list')
        return { id: row.id, name: row.name }
      }),
    tool('bot_department_delete', 'Delete a bot department. Its bots move to the Bots section; no bot or chat is deleted. The user is asked to approve it.', object({ id: { type: 'string' } }, ['id']),
      async (args) => {
        const result = await deleteDepartment(store, owner, str(args.id) ?? '')
        if (result === undefined) throw new ToolRefusal('no such department; call bot_department_list')
        return { deleted: true, bots_moved: result.moved }
      }),
    tool('bot_move', 'File a bot in a department, or in none (department_id null). Moving never changes who the bot can ask. The user is asked to approve it.',
      object({ bot_id: { type: 'string' }, department_id: { type: ['string', 'null'] } }, ['bot_id', 'department_id']),
      async (args) => {
        const bot = await updateBotProfile(store, owner, str(args.bot_id) ?? '', { department_id: args.department_id === null ? null : str(args.department_id) ?? null })
        if (bot === undefined) throw new ToolRefusal('no such bot; call bot_list')
        return { id: bot.id, department_id: bot.department_id ?? null }
      }),
    tool('bot_set_presence', 'Pause or resume a bot (presence paused or available). The user is asked to approve it.',
      object({ bot_id: { type: 'string' }, presence: { type: 'string', enum: ['available', 'paused'] } }, ['bot_id', 'presence']),
      async (args) => {
        const bot = await updateBotProfile(store, owner, str(args.bot_id) ?? '', { presence: args.presence === 'paused' ? 'paused' : 'available' })
        if (bot === undefined) throw new ToolRefusal('no such bot; call bot_list')
        return { id: bot.id, presence: bot.presence }
      }),
    tool('library_add', 'Save an agent from a Library entry (a ref from library_search) to the user\'s agents. The user is asked to approve it. If the name is taken the agent is named "Name (Source)". Returns the new agent\'s id for project_create.',
      object({
        ref: { type: 'string', description: 'The entry\'s ref from library_search.' },
        name: { type: 'string', minLength: 1, maxLength: 80, description: 'A different name. Omit to keep the Library name.' },
      }, ['ref']),
      async (args) => {
        const ref = str(args.ref)
        if (!ref) throw new ToolRefusal('ref is required; call library_search first')
        let draft: AgentDraft
        let label: string
        const builtin = (await deps.library.builtin()).find(i => i.ref === ref)
        if (builtin) {
          draft = builtin.draft
          label = builtin.source
        } else {
          const found = (await deps.library.sources(owner)).flatMap(({ source, candidates }) => candidates.map(c => ({ label: source.label, url: c.url }))).find(c => refOf(c.label, c.url) === ref)
          if (!found) throw new ToolRefusal(`no Library entry "${ref}"; call library_search for the refs`)
          draft = await deps.library.draft(found.url)
          label = found.label
        }
        const name = nameForAdd(str(args.name) ?? draft.name ?? 'Agent', label, await savedNames())
        // Wire tools (MCP servers with URLs and keys) are never added by a model; the user can add them on the Agents page.
        const params: CreateAgentParams = {
          model: draft.model ?? deps.defaultModel,
          name,
          description: descriptionOf({
            ...(draft.description === undefined ? {} : { description: draft.description }),
            metadata: draft.metadata ?? {},
            instructions: draft.instructions ?? null,
          }),
          instructions: draft.instructions ?? null,
          metadata: { ...(draft.metadata ?? {}), library_source: label, library_ref: ref },
          ...(draft.host_tools ? { host_tools: draft.host_tools } : {}),
          ...(draft.multi_agent ? { multi_agent: draft.multi_agent } : {}),
          ...(typeof draft.browser === 'boolean' ? { browser: draft.browser } : {}),
          ...(draft.apps ? { apps: clampGrants(draft.apps, deps.callerGrants ?? null) } : {}),
        }
        const created = await createSavedAgent(store, owner, params)
        return { id: created.id, name: created.name, link: `/agents/${created.id}` }
      }),

    tool('environment_list', 'List the user\'s environments (where chats run: isolated sandboxes and folders on this server) with their state, template and what each already has (`has`; every sandbox also has Debian, Python 3.11, Node 24, git), plus `limits` (sandboxes, running, creates this hour) and a `note` when one is reached: check them before proposing a new sandbox. Use an id here for project_create. `chat_only` ones belong to a single chat and are deleted with it; do not use them for projects.',
      object({}),
      async () => {
        const records = await allEnvironments()
        const view = await softLimits(deps.sandboxLimits)
        return {
          ...(view ?? {}),
          environments: await Promise.all(records.map(async (record) => {
            const env = await deps.describe(record)
            return {
              id: env.id,
              name: env.name ?? record.provider_metadata['name'] ?? null,
              provider: env.provider,
              state: env.sandbox?.state ?? env.status,
              ...(env.template_id ? { template_id: env.template_id } : {}),
              ...(await setupOf(record, env.template_id)),
              ...(env.session_id ? { chat_only: true } : {}),
              ...(env.error ? { error: env.error } : {}),
              link: `/sandboxes/${env.id}`,
            }
          })),
        }
      }),
  ]
  for (const definition of tools) {
    if (deps.omitChatTool === true && definition.name === 'chat_move_to_project') continue
    agentCtx.tools.register(definition)
  }

  // Creating and changing need the user's approval; the approval bridge turns this into a required action.
  if (typeof (agentCtx as { on?: unknown }).on !== 'function') return
  const approve = async (exec: { name: string; arguments: unknown }, next: () => Promise<unknown>): Promise<unknown> => {
    if (!ASK_TOOLS.has(exec.name) && !(deps.askSchedules === true && SCHEDULE_ASK_TOOLS.has(exec.name))) return next()
    const text = await approvalText(exec.name, (exec.arguments ?? {}) as Args)
    return { kind: 'ask' as const, reason: text, displayReason: { en: text } }
  }
  agentCtx.on('tools/pre-execute', approve as never)

  /** One line naming what the call creates or changes, with names rather than ids where they can be read. */
  async function approvalText(name: string, args: Args): Promise<string> {
    const envName = async (id: unknown) => {
      const record = typeof id === 'string' ? await store.environments.get(owner, id).catch(() => undefined) : undefined
      return record?.provider_metadata['name'] ?? (typeof id === 'string' ? id : undefined)
    }
    const agentName = async (id: unknown) => {
      if (typeof id !== 'string') return undefined
      if (deps.builtinAgentIds?.has(id)) return id
      return (await store.agents.get(owner, id).catch(() => undefined))?.name ?? id
    }
    const projectName = async (id: unknown) => (typeof id === 'string' ? (await store.projects.get(owner, id).catch(() => undefined))?.name ?? id : undefined)
    if (name === 'project_create' || name === 'project_update') {
      const parts = [
        typeof args.agent_id === 'string' ? `agent "${String(await agentName(args.agent_id))}"` : args.agent_id === null ? 'default agent' : undefined,
        typeof args.environment_id === 'string' ? `environment "${String(await envName(args.environment_id))}"` : args.environment_id === null ? 'no environment' : undefined,
        str(args.directory) ? `folder ${String(str(args.directory))}` : undefined,
        args.pinned === true ? 'pinned' : undefined,
        args.instructions === null ? 'no instructions' : str(args.instructions) ? `instructions "${str(args.instructions)!.replace(/\s+/gu, ' ').slice(0, 400)}${str(args.instructions)!.length > 400 ? '…' : ''}"` : undefined,
      ].filter(Boolean)
      const label = name === 'project_create' ? `Create project "${str(args.name) ?? ''}"` : `Update project "${String(await projectName(args.id))}"${str(args.name) ? ` (rename to "${String(str(args.name))}")` : ''}`
      return parts.length > 0 ? `${label}: ${parts.join(', ')}` : label
    }
    if (name === 'chat_move_to_project') {
      const which = str(args.session_id) && str(args.session_id) !== deps.sessionId ? `chat ${String(str(args.session_id))}` : 'this chat'
      return args.project_id === null ? `Move ${which} out of its project` : `Move ${which} to project "${String(await projectName(args.project_id))}"`
    }
    if (name === 'schedule_create') {
      const when = str(args.rrule)?.split('\n').find(line => line.startsWith('RRULE:'))?.slice(6) ?? str(args.at) ?? str(args.scheduledAt) ?? ''
      const prompt = (str(args.prompt) ?? '').replace(/\s+/gu, ' ').slice(0, 160)
      return `Create schedule "${str(args.title) ?? 'Scheduled task'}"${when ? ` (${when})` : ''}${prompt ? `: ${prompt}` : ''}`
    }
    if (name === 'bot_new') return `Create bot ${str(args.name) ? `"${String(str(args.name))}"` : '(new)'}${str(args.description) ? `: ${String(str(args.description))}` : ''}`
    if (name === 'bot_department_create') return `Create bot department "${str(args.name) ?? ''}"`
    if (name === 'bot_department_rename') return `Rename bot department ${str(args.id) ?? ''} to "${str(args.name) ?? ''}"`
    if (name === 'bot_department_delete') return `Delete bot department ${str(args.id) ?? ''}`
    if (name === 'bot_move') return `Move bot ${str(args.bot_id) ?? ''} to ${args.department_id === null ? 'no department' : `department ${str(args.department_id) ?? ''}`}`
    if (name === 'bot_set_presence') return `Set bot ${str(args.bot_id) ?? ''} to ${str(args.presence) ?? ''}`
    if (name === 'schedule_edit') return `Change schedule ${str(args.id) ?? ''}`
    const ref = str(args.ref) ?? ''
    return `Add agent ${str(args.name) ? `"${String(str(args.name))}" ` : ''}from the Library (${ref})`
  }
}
