/**
 * Tool groups: the one table that says which tools belong together, and the rules that turn
 * "server default, preset, agent, chat" into the tools a chat does not get.
 *
 * Groups only ever hide tools. They compile to the names the existing `host_tools` mask hides
 * (`withToolFilter` for tools this API registers, DSH's own `tools.restrict` for DSH's), so a group
 * can never add a tool, grant an app, skip an approval or make an always-ask tool stop asking.
 *
 * Adding a group or moving a tool is a change to `TOOL_GROUPS` below and nothing else.
 */

/** How a group is loaded. Wave 2 adds `listed` and `searchable`; they are refused until then. */
export type ToolMode = 'loaded' | 'off'
export const TOOL_MODES: readonly ToolMode[] = ['loaded', 'off']
/** Modes the design names but this build does not offer yet. */
const FUTURE_MODES: readonly string[] = ['listed', 'searchable']

/** Mode per group id; a group that is absent follows the layer below. */
export type ToolGroupModes = Partial<Record<string, ToolMode>>

/** Which kind of agent a chat runs: server defaults are set per kind. */
export type ToolKind = 'agent' | 'bot' | 'builtin'
export const TOOL_KINDS: readonly ToolKind[] = ['agent', 'bot', 'builtin']

/** One group of tools. */
export interface ToolGroup {
  /** Stable id used on the wire (`tool_groups.<id>`). */
  id: string
  label: string
  /** One plain sentence for a person choosing. */
  summary: string
  /** Tool names, in the order they are listed. DSH's own tools and this API's alike. */
  tools: readonly string[]
  /** Prefixes of tools that exist only at run time (the Composio tools, saved app tools). */
  prefixes?: readonly string[]
  /** Cannot be turned off (the tools every chat needs). */
  locked?: boolean
  /**
   * Where the group sits in the tool list, so the model-request prefix (the KV cache) is shared as widely as it can be:
   * `shared` (every agent and bot) first, then `kind` (groups that differ by kind of agent or setting), then `agent`
   * (differs per agent: its apps and their tools). Within a group, tools are ordered by name.
   */
  block: 'shared' | 'kind' | 'agent'
}

/** Rank of a block in the tool list. */
export const BLOCK_RANK: Readonly<Record<ToolGroup['block'], number>> = { shared: 0, kind: 1, agent: 2 }

/** The Composio MCP tool prefix is `mcp__<serverLabel>__`; this is the default label. */
export const COMPOSIO_TOOL_PREFIX = 'mcp__composio__'

/** The built-in groups, in the fixed order tools are listed in (group order, then name). */
export const BUILTIN_TOOL_GROUPS: readonly ToolGroup[] = [
  {
    id: 'core',
    block: 'shared',
    label: 'Core',
    summary: 'Files, shell, web, questions, todo list, skills and publishing.',
    locked: true,
    tools: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'read_image', 'ask_user_question', 'todo_write', 'skill', 'web_search', 'web_fetch', 'present', 'job_list', 'job_output', 'job_kill', 'working_directory', 'run_python', 'secret_request', 'publish_site'],
  },
  {
    id: 'documents',
    block: 'shared',
    label: 'Documents and small apps',
    summary: 'Documents, sheets, slides and mini apps beside the chat, and turning files into other kinds. Off: only plain files.',
    tools: ['show_app', 'read_app', 'edit_app', 'edit_doc', 'edit_cells', 'run_sheet', 'run_doc', 'convert_file', 'check_page'],
  },
  {
    id: 'bots',
    block: 'kind',
    label: 'Bots',
    summary: 'See and file bots, set their presence, create new ones and hand work to them. Plain saved agents do not need these.',
    tools: ['bot_list', 'bot_new', 'bot_move', 'bot_set_presence'],
  },
  {
    id: 'manage',
    block: 'kind',
    label: 'Manage Agentry',
    summary: 'Create and change agents, projects, bots, environments, the Library, saved app tools and skills.',
    tools: [
      'agent_tools', 'agent_list', 'agent_get', 'agent_create', 'agent_update',
      'project_list', 'project_create', 'project_update', 'chat_move_to_project', 'project_file_save',
      'library_search', 'library_add', 'environment_list',
      'apps_tools_search', 'app_tool_create', 'app_tool_list', 'app_tool_delete',
      'skill_create', 'skill_install',
    ],
  },
  {
    id: 'bot_departments',
    block: 'kind',
    label: 'Bot departments and settings',
    summary: 'Create, rename and delete the folders bots are filed in, and change the settings of bots.',
    tools: ['agentry_bots', 'bot_department_list', 'bot_department_create', 'bot_department_rename', 'bot_department_delete'],
  },
  {
    id: 'workflows',
    block: 'kind',
    label: 'Workflows',
    summary: 'Build, run, test and repair workflows.',
    tools: ['agentry_workflows'],
  },
  {
    id: 'kanban',
    block: 'kind',
    label: 'Kanban board',
    summary: 'Read the board, add cards, start them and send them back.',
    tools: ['agentry_kanban'],
  },
  {
    id: 'routines',
    block: 'kind',
    label: 'Routines',
    summary: 'Scheduled tasks: create, list, view and edit.',
    tools: ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'],
  },
  {
    id: 'sandboxes',
    block: 'kind',
    label: 'Sandboxes',
    summary: 'Create, start, stop and delete sandboxes, run commands in them and copy files in and out.',
    tools: ['sandbox_list', 'sandbox_templates', 'sandbox_create', 'sandbox_start', 'sandbox_stop', 'sandbox_exec', 'sandbox_pull', 'sandbox_push', 'sandbox_delete'],
  },
  {
    id: 'helpers',
    block: 'kind',
    label: 'Helpers',
    summary: 'Workflows, goals, and handing work to helpers, saved agents and coding tools.',
    tools: ['workflow', 'list_subagent_models', 'create_goal', 'get_goal', 'update_goal'],
  },
  {
    id: 'learning',
    block: 'kind',
    label: 'Learning',
    summary: 'Remember notes, learn skills from chats and look back through past chats (only when the agent learns).',
    tools: ['remember', 'learn_skill', 'session_search'],
  },
  {
    id: 'mcp_resources',
    block: 'kind',
    label: 'MCP resources',
    summary: 'List and read the resources of the agent\'s own MCP servers.',
    tools: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'],
  },
  {
    id: 'workspace_deps',
    block: 'kind',
    label: 'Workspace dependencies',
    summary: 'Install the dependencies a coding workspace needs.',
    tools: ['load_workspace_dependencies'],
  },
  {
    id: 'apps',
    block: 'agent',
    label: 'Apps',
    summary: 'Connected apps: look up and connect them, Gmail and Calendar, saved app tools, and the Composio search-and-run tools.',
    tools: [
      'apps_list', 'apps_connect',
      'gmail_search_emails', 'gmail_read_email', 'gmail_read_email_thread', 'gmail_create_draft', 'gmail_send_email', 'gmail_reply_to_thread',
      'googlecalendar_list_events', 'googlecalendar_list_calendars', 'googlecalendar_create_event', 'googlecalendar_update_event', 'googlecalendar_delete_event',
      'mcp__composio__COMPOSIO_SEARCH_TOOLS', 'mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL', 'mcp__composio__COMPOSIO_GET_TOOL_SCHEMAS',
    ],
    prefixes: [COMPOSIO_TOOL_PREFIX],
  },
]

/** The groups, in the fixed order tools are listed in (group order, then name). Mutable so external groups can be added at startup. */
export const TOOL_GROUPS: ToolGroup[] = [...BUILTIN_TOOL_GROUPS]

/** Group ids, in order. */
export let TOOL_GROUP_IDS: readonly string[] = TOOL_GROUPS.map(group => group.id)

let GROUP_OF = new Map<string, string>()
function rebuildGroupIndex(): void {
  GROUP_OF = new Map<string, string>()
  for (const group of TOOL_GROUPS) for (const tool of group.tools) GROUP_OF.set(tool, group.id)
  TOOL_GROUP_IDS = TOOL_GROUPS.map(group => group.id)
}
rebuildGroupIndex()

/** Registers external tool groups (replaces any previous set). Called once at startup from config resolution. */
export function registerExternalToolGroups(groups: readonly ToolGroup[]): void {
  TOOL_GROUPS.splice(0, TOOL_GROUPS.length, ...BUILTIN_TOOL_GROUPS, ...groups.map((g) => ({ ...g, tools: [...g.tools], ...(g.prefixes ? { prefixes: [...g.prefixes] } : {}) })))
  rebuildGroupIndex()
}

/** The groups, in the fixed order tools are listed in (group order, then name). */
export function toolGroups(): readonly ToolGroup[] {
  return TOOL_GROUPS
}



/**
 * @param tool - a tool name.
 * @param extra - names that exist only at run time and belong to a group (the chat's saved app tools).
 * @returns the id of the group the tool belongs to, or `undefined` for a tool no group governs (always present).
 */
export function groupOfTool(tool: string, extra?: ReadonlyMap<string, string>): string | undefined {
  const known = GROUP_OF.get(tool) ?? extra?.get(tool)
  if (known !== undefined) return known
  return TOOL_GROUPS.find(group => group.prefixes?.some(prefix => tool.startsWith(prefix)))?.id
}

/**
 * What the server defaults are when config says nothing: every group loaded (what agents had before
 * groups existed), except workflows and Kanban (each switched on per agent or bot), the bot-only tools for plain saved agents (they never use them) and the bot-department tools,
 * which only the built-in Agentry bot and assistant keep.
 */
export function shippedDefaults(): Record<ToolKind, Record<string, ToolMode>> {
  const all = (): Record<string, ToolMode> => Object.fromEntries(TOOL_GROUP_IDS.map(id => [id, 'loaded' as ToolMode]))
  return {
    // Plain saved agents leave out the bot-only tools; bots have everything but the department tools.
    agent: { ...all(), bots: 'off', bot_departments: 'off', workflows: 'off', kanban: 'off' },
    bot: { ...all(), bot_departments: 'off', workflows: 'off', kanban: 'off' },
    builtin: all(),
  }
}

/**
 * Check a `tool_groups` object (agent, bot, chat, preset or server default).
 * @param value - the supplied value; `null` and `undefined` are fine (nothing changed).
 * @param field - name used in the message.
 * @returns an error message for the caller to answer 400 with, or `undefined`.
 */
export function validateToolGroups(value: unknown, field = 'tool_groups'): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) return `${field} must be an object of group id to mode`
  for (const [id, mode] of Object.entries(value)) {
    const group = TOOL_GROUPS.find(candidate => candidate.id === id)
    if (group === undefined) return `${field}: unknown tool group "${id}"; the groups are ${TOOL_GROUP_IDS.join(', ')}`
    if (typeof mode !== 'string') return `${field}.${id} must be a mode string`
    if (FUTURE_MODES.includes(mode)) return `${field}.${id}: mode "${mode}" is not yet supported; use loaded or off`
    if (!(TOOL_MODES as readonly string[]).includes(mode)) return `${field}.${id}: unknown mode "${mode}"; use loaded or off`
    if (group.locked === true && mode !== 'loaded') return `${field}.${id}: the ${group.label} group cannot be turned off (hide single tools with host_tools.deny)`
  }
  return undefined
}

/** The layers a chat's modes come from, lowest first. */
export interface ToolLayers {
  /** `tools.defaults.<kind>` after config. */
  server: Readonly<Record<string, ToolMode>>
  /** The preset the agent follows (or the chat's own preset). */
  preset?: ToolGroupModes | undefined
  /** The agent's own changes. */
  agent?: ToolGroupModes | null | undefined
  /** This chat's changes. */
  chat?: ToolGroupModes | null | undefined
}

/** Where a group's mode came from. */
export type ToolModeSource = 'server' | 'preset' | 'agent' | 'chat'

/** The modes a chat ends up with, and where each one came from. */
export interface ResolvedToolModes {
  modes: Record<string, ToolMode>
  sources: Record<string, ToolModeSource>
}

/**
 * Settle every group: chat over agent over preset over server default; a locked group is always loaded.
 * @param layers - the layers; each may name only some groups.
 */
export function resolveToolModes(layers: ToolLayers): ResolvedToolModes {
  const modes: Record<string, ToolMode> = {}
  const sources: Record<string, ToolModeSource> = {}
  for (const group of TOOL_GROUPS) {
    let mode: ToolMode = layers.server[group.id] ?? 'loaded'
    let source: ToolModeSource = 'server'
    for (const [layer, name] of [[layers.preset, 'preset'], [layers.agent, 'agent'], [layers.chat, 'chat']] as const) {
      const next = layer?.[group.id]
      if (next !== undefined) { mode = next; source = name }
    }
    if (group.locked === true) { mode = 'loaded'; source = 'server' }
    modes[group.id] = mode
    sources[group.id] = source
  }
  return { modes, sources }
}

/**
 * The tool names the groups that are `off` take away, from the static table.
 * Tools that exist only at run time are matched by {@link toolHiddenByGroups}.
 * @param modes - settled modes.
 */
export function hiddenToolNames(modes: Readonly<Record<string, ToolMode>>): string[] {
  const names: string[] = []
  for (const group of TOOL_GROUPS) if (modes[group.id] === 'off') names.push(...group.tools)
  return names
}

/** The tools of the bot groups (`bots`, `bot_departments`): hidden for every chat while the `bots` feature is off. */
export function botGroupToolNames(): string[] {
  return TOOL_GROUPS.filter(group => group.id === 'bots' || group.id === 'bot_departments').flatMap(group => [...group.tools])
}

/**
 * Whether a groups-off setting hides one tool, including run-time ones.
 * @param tool - tool name.
 * @param modes - settled modes.
 * @param extra - run-time tool names with their group (the chat's saved app tools belong to `apps`).
 */
export function toolHiddenByGroups(tool: string, modes: Readonly<Record<string, ToolMode>>, extra?: ReadonlyMap<string, string>): boolean {
  const group = groupOfTool(tool, extra)
  return group !== undefined && modes[group] === 'off'
}
