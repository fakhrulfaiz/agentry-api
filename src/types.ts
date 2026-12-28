/**
 * OpenAI Agents API wire types (`OpenAI-Beta: agents=v1`).
 *
 * Defined locally so this package has no runtime dependency on the OpenAI SDK.
 *
 * Reference: https://developers.openai.com/api/docs/guides/agents-api
 */

import type { AgentLearning } from './learning-settings.ts'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'
import type {
  OAILocalEnvironment,
  OAISandboxEnvironment,
  OAISandboxSessionEnvironment,
} from './environment-types.ts'
import type { OwnerId } from './auth/authenticator.ts'

import type { ConnectRequest } from './connect-request.ts'
import type { ToolGroupModes, ToolMode } from './tool-groups.ts'
import type { ToolCallDelta } from './history/tool-stream.ts'

/** Conversation roles accepted on input messages. */
export type Role = 'user' | 'assistant' | 'system'
/** Session lifecycle reported on `agent.session` resources. */
export type SessionStatus = 'idle' | 'in_progress' | 'requires_action' | 'failed'
/** Turn lifecycle reported on `agent.session.turn` resources. */
export type TurnStatus = 'queued' | 'in_progress' | 'waiting' | 'completed' | 'failed' | 'cancelled'
/** Item completion reported on saved session items. */
export type ItemStatus = 'in_progress' | 'completed' | 'incomplete'
/** Tool-call completion reported on function, MCP, and command items. */
export type ToolCallStatus = 'in_progress' | 'completed' | 'failed' | 'incomplete'
/** Service-tier selection accepted on agent and session updates. */
export type ServiceTier = 'auto' | 'default' | 'flex' | 'priority' | 'fast'
/** Reasoning effort accepted on agent configuration. */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * Best-effort token accounting on session and turn resources.
 *
 * Cached tokens are included in `input_tokens`. Reasoning tokens are included
 * in `output_tokens`. Counts may be `null` when unknown.
 */
export interface OAITokenUsage {
  input_tokens: number
  input_tokens_details: { cached_tokens: number }
  output_tokens: number
  output_tokens_details: { reasoning_tokens: number }
  total_tokens: number
}

/** Cursor page returned by list endpoints. */
export interface OAIListResponse<T> {
  object: 'list'
  data: T[]
  first_id: string | null
  last_id: string | null
  has_more: boolean
}

/** An owner-scoped grouping of sessions. `null` environment means the default workspace. */
export interface OAIProject {
  id: string
  object: 'project'
  name: string
  status: 'active' | 'archived'
  pinned: boolean
  agent_id: string | null
  environment: OAIEnvironmentConfig | null
  /** What every chat in the project is told; absent or empty: nothing. */
  instructions?: string | null
  archived_at: number | null
  created_at: number
  updated_at: number
}

/**
 * Page query for `projects.list`. `status` defaults to `active`, `limit` to 20,
 * and `order` to `desc`. `after` is the last id of the previous page, as in
 * `OwnedCollection`; a foreign id starts the list from the beginning.
 */
export interface ProjectListQuery {
  owner: OwnerId
  status?: 'active' | 'archived' | 'all'
  limit?: number
  after?: string
  order?: 'desc' | 'asc'
}

/** Custom function tool the application implements. */
export interface OAIFunctionTool {
  type: 'function'
  name: string
  description?: string
  parameters?: Record<string, unknown>
  defer_loading?: boolean
}

/** Built-in tool-search tool. */
export interface OAIToolSearchTool {
  type: 'tool_search'
}

/** Built-in programmatic tool-calling tool. */
export interface OAIProgrammaticToolCallingTool {
  type: 'programmatic_tool_calling'
  enabled?: boolean
}

/** Streamable HTTP transport for a wire MCP server. */
export interface OAIMcpHttpTransport {
  type: 'http'
  server_url: string
  headers?: Record<string, string>
}

/** Stdio transport for a wire MCP server. */
export interface OAIMcpStdioTransport {
  type: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
}

/** MCP server connection declared on an agent. */
export interface OAIMcpTool {
  type: 'mcp'
  server_label: string
  transport: OAIMcpHttpTransport | OAIMcpStdioTransport
  allowed_tools?: string[] | null
  required?: boolean
  connection_origin?: 'service' | 'environment'
  credential_id?: string | null
  request_metadata?: Record<string, unknown>
}

/** Built-in web-search tool. */
export interface OAIWebSearchTool {
  type: 'web_search'
  mode?: 'disabled' | 'cached' | 'live'
  context_size?: 'low' | 'medium' | 'high'
  allowed_domains?: string[] | null
  location?: unknown
}

/** One tool entry on an agent configuration. */
export type OAIToolConfig =
  | OAIFunctionTool
  | OAIToolSearchTool
  | OAIProgrammaticToolCallingTool
  | OAIMcpTool
  | OAIWebSearchTool

/** Subagent delegation controls. */
export interface OAIMultiAgentConfig {
  enabled: boolean
  max_concurrent_subagents?: number | null
}

/** Which saved agents this agent may hand work to. Ids survive renames. */
export interface AgentDelegation {
  mode: 'any' | 'choose' | 'off'
  agent_ids: string[]
}

/** Reasoning controls. */
export interface OAIReasoningConfig {
  effort?: ReasoningEffort | null
  summary?: 'auto' | 'none' | null
}

/** Output format and verbosity. */
export interface OAITextConfig {
  format?: { type: 'text' } | { type: 'json_schema'; schema: Record<string, unknown> }
  verbosity?: 'low' | 'medium' | 'high'
}

/**
 * DSH extension: per-session Host tool mask mapped to `agentCtx.tools.restrict()`.
 * Omitted or `null` leaves every Host profile tool visible.
 */
export interface OAIHostToolsConfig {
  /** Keep only these Host tool names (intersect with `deny` when both are set). */
  allow?: string[] | null
  /** Hide these Host tool names from the model and execution. */
  deny?: string[] | null
}

/** One Host tool schema from `GET /agents/tools`. */
export interface OAIHostToolCatalogEntry {
  name: string
  description: string
  parameters: Record<string, unknown>
  source: 'host'
}

/** One entry of `GET /agents/skills`. */
export interface AgentSkill {
  name: string
  description?: string
  /** Where the skill came from: `builtin`, an install source (`upload`, `github`, `editor`, `chat`), or a Host discovery source such as `bundled`. */
  source?: string
  /** `builtin` (Agentry's own), `library` (the owner's), `private` (this agent's), `project` (this chat's project's), `sandbox` (in this chat's sandbox), or `bundled` (always on, such as `office-*`). */
  kind: 'builtin' | 'library' | 'private' | 'project' | 'sandbox' | 'bundled'
  /** Installed skill id (`library` and `private` only). */
  id?: string
  /** Whether an installed skill includes executable files. */
  has_scripts?: boolean
  /** Whether the session's agent (or the default chat, without `session_id`) uses the skill. */
  enabled: boolean
}

/** Agentry extension: Composio app grants, toolkit slug to `'all'` or exact tool slugs. */
export type AgentAppGrants = Record<string, 'all' | string[]>

/**
 * Agentry extension: which skills a saved agent uses. Absent or `null` uses
 * every built-in; an explicit selection uses exactly the listed built-ins and
 * library skills. The agent's private skills always apply.
 */
export interface AgentSkillSelection {
  /** Built-in skill names. */
  builtin: string[]
  /** Library skill ids (`skill_…`). */
  library: string[]
}

/** One entry of `GET /agents/commands`. */
export interface AgentCommand {
  name: string
  description: string
  /** Placeholder for the free-form text after the name; absent when the command takes none. */
  input_hint?: string
  accepts_attachments: boolean
}

/** Saved or session-local agent configuration. */
export interface OAIAgent {
  id: string
  object: 'agent'
  created_at: number
  updated_at: number
  name: string | null
  /** One-line summary used by the Agents page and the delegation catalog. */
  description?: string
  instructions: string | null
  model: string | null
  metadata: Record<string, string>
  tools: OAIToolConfig[]
  /** DSH extension: Host profile tool allow/deny mask. */
  /** Agentry extension: Composio app grants; absent or `null` is unrestricted (legacy `metadata.connectors` still read). */
  apps?: AgentAppGrants | null
  /** Agentry extension: `ask` (default) approves each write on the user's behalf; `auto` does not ask. */
  send_policy?: 'ask' | 'auto' | null
  /** Agentry extension: how much the agent may do without asking; absent is `ask`. See `ApprovalMode`. */
  approval_mode?: ApprovalMode
  /** Agentry extension: remembered approvals ("Always allow"), at most 50 keys such as `cmd:ls -la`, `composio:GMAIL_SEND_EMAIL`, `tool:agent_update`. */
  always_allow?: string[]
  /** Agentry extension: when true the agent does not write code: its file-writing and command tools are removed and it hands coding to the coding tool the owner chose ("Hand over all coding"); absent is false. */
  hand_over_coding?: boolean
  /** Agentry extension: the coding tool that is this agent's or bot's brain (`{ tool, model? }`, for example `{ tool: 'codex', model: null }`; a null model is the tool's own); every plain message goes to it as `@tool message`. Absent or null: Agentry's own loop. */
  brain?: { tool: string; model?: string | null; in_chat?: boolean } | null
  /** Agentry extension: the outside agent this one runs on (`<provider>/<id>` from `GET /agents/harnesses`); `model` is then that agent's own model, null for its default. Null: Agentry's own loop on purpose. Absent: not chosen. Not together with `brain`. */
  runs_on?: string | null
  /** Agentry extension: skill selection; see `AgentSkillSelection`. */
  skills?: AgentSkillSelection | null
  /** Agentry extension: the web browser (Playwright MCP, sandbox chats only); absent or `null` is auto: the browser when the chat's sandbox has it (server default `browser.default`). */
  browser?: boolean | null
  /** Agentry extension: this computer's screen (desktop app, chats on This computer only): true lets the agent see and act in the person's apps, asked first in each chat. Absent or `null` is off. */
  screen?: boolean | null
  /** Agentry extension: the person's own computers, by the windows they share in Agentry Link: `look` reads them, `use` also clicks and types. Asked first in each chat. Absent, `null` or `off`: no such tools. */
  computers?: 'off' | 'look' | 'use' | null
  /** Agentry extension: learning from chats (skills and notes the agent proposes); absent is everything off. Needs the server's self-learning plugin. */
  learning?: AgentLearning | null
  host_tools?: OAIHostToolsConfig | null
  /** Agentry extension: tool groups this agent changes from its preset or the server default (`src/tool-groups.ts`); absent or `{}` changes nothing. */
  tool_groups?: ToolGroupModes | null
  /** Agentry extension, only for the crowned Agentry bot: the same as `tool_groups`, for its chats behind the Ask Agentry button. Absent: those follow `tool_groups`. On update the map sent replaces the stored one; `null` follows `tool_groups` again. */
  app_tool_groups?: ToolGroupModes | null
  /** Agentry extension: the Agentry preset (not a DSH agent preset) this agent starts from; absent or `null` follows the server default for its kind. */
  preset?: string | null
  /** Agentry extension: ids (`mcps_...`) of the owner's registry MCP servers (`GET /v1/agents/mcp_servers`) this agent uses, mounted like inline `type: "mcp"` tools; at most 20. On update the list sent replaces the stored one (`[]` or `null` clears it). */
  mcp_servers?: string[] | null
  multi_agent?: OAIMultiAgentConfig | null
  /** Agentry extension: saved agents this one may delegate to. */
  delegation?: AgentDelegation
  reasoning?: OAIReasoningConfig | null
  service_tier?: ServiceTier | null
  text?: OAITextConfig | null
  /** Read-only, on get and list: learned notes and skills of this agent still waiting for the owner. */
  learning_pending?: number
  /** Agentry extension: a built-in agent (`src/builtin-agents.ts`), listed for every owner and read-only. */
  built_in?: boolean
}

/** Presence shown on a bot's contact card. */
export type BotPresence = 'available' | 'working' | 'needs_you' | 'paused'
export type BotMascotBody = 'pointer' | 'orb' | 'tile' | 'capsule' | 'drop' | 'prism' | 'comet'
  | 'ghost' | 'cat' | 'bunny' | 'bear' | 'cloud' | 'star' | 'flower' | 'cookie' | 'heart' | 'droid' | 'egg' | 'hexagon' | 'sprout' | 'mushroom' | 'gem' | 'pebble'
export type BotMascotTexture = 'glossy' | 'plush' | 'clay' | 'metal' | 'spots' | 'stripes'
export type BotMascotFace = 'friendly' | 'curious' | 'focused' | 'sleepy' | 'playful' | 'calm' | 'wink' | 'surprised' | 'thoughtful'
  | 'happy' | 'laughing' | 'cool' | 'cheeky' | 'smirk' | 'shy' | 'determined' | 'grumpy' | 'dreamy' | 'starry' | 'smitten' | 'pixel' | 'cyclops'

/**
 * A bot's social layer. The bot itself is an agent row marked `metadata.kind =
 * 'bot'`; this record holds the room-facing details that are not part of the
 * saved agent. `id` and `bot_id` are the same value (the agent id).
 */
export interface BotProfile {
  id: string
  bot_id: string
  object: 'bot'
  owner_id: string
  source_agent_id: string | null
  name: string
  description: string | null
  handle: string
  greeting: string | null
  social_prompt: string | null
  /** Avatar icon name from `AGENT_ICON_NAMES`, copied from the source agent. */
  icon?: string
  /** Avatar colour name from `AGENT_COLOR_NAMES`. */
  color?: string
  /** Agentry mascot body silhouette. */
  mascot_body?: BotMascotBody
  /** Agentry mascot face design. */
  mascot_face?: BotMascotFace
  /** What the mascot's body is made of; without it, glossy. */
  mascot_texture?: BotMascotTexture
  presence: BotPresence
  /** The server this bot was moved to; it is paused here. */
  moved_to?: string
  /** `null` means every bot of this owner; otherwise an explicit allow-list. */
  contact_scope: string[] | null
  /** Sandbox environment the bot works in; `null` or absent runs on this server. */
  environment_id?: string | null
  /** How the bot gets its computer. Absent on bots made before computers: `sandbox` when `environment_id` is set, else `server`. */
  computer_kind?: BotComputerKind
  /** The sandbox service its `shared`, `own` or `desktop` computer is on; set by the owner's choice, or when that computer is first made. */
  computer_service?: string
  /** Folder under `/workspace/bots/` the bot works in on the shared computer; set when first used, then never changed. */
  computer_folder?: string
  /** Department folder; `null` or absent means the Bots section. */
  department_id?: string | null
  /** Record the screen of turns that use a desktop computer (Replay). Absent means on. */
  record_screen?: boolean
  /** Approval level of the bot's chats; absent means `ask`. */
  approval_mode?: ApprovalMode
  /** Remembered approvals ("Always allow"), at most 50. */
  always_allow?: string[]
  created_at: number
  updated_at: number
}

/** A named folder of bots, per owner. Folders group bots; they never limit who a bot can ask. */
export interface BotDepartment {
  id: string
  object: 'bot_department'
  owner_id: string
  name: string
  /** Creation order; reserved for drag reordering. */
  position: number
  created_at: number
  updated_at: number
}

/** `own` and `desktop` are made for the bot on first use; `shared` is the one computer all of the owner's `shared` bots use; `sandbox` is one the owner picked; `server` has no sandbox. */
export type BotComputerKind = 'own' | 'desktop' | 'shared' | 'sandbox' | 'server'

/** A bot's computer on the wire. */
export interface BotComputer {
  kind: BotComputerKind
  environment_id: string | null
  /** The sandbox service of a `shared`, `own` or `desktop` computer. */
  service_id?: string
}

/** A chat's computer override: the owner's shared computer, a sandbox or the server. */
export interface RoomComputer {
  kind: 'shared' | 'sandbox' | 'server'
  environment_id: string | null
  /** The sandbox service of the `shared` computer; absent: the bot's. */
  service_id?: string
}

/** Fields of `BotProfile` a caller may change. */
export interface BotUpdate {
  /** Sets the computer; `environment_id` is read only for `sandbox`. */
  computer?: { kind: BotComputerKind; environment_id?: string | null; service_id?: string }
  environment_id?: string | null
  department_id?: string | null
  record_screen?: boolean
  approval_mode?: ApprovalMode
  always_allow?: string[]
  name?: string
  handle?: string
  greeting?: string | null
  social_prompt?: string | null
  icon?: string
  color?: string
  mascot_body?: BotMascotBody
  mascot_face?: BotMascotFace
  /** What the mascot's body is made of; without it, glossy. */
  mascot_texture?: BotMascotTexture
  presence?: BotPresence
  contact_scope?: string[] | null
}

/** A 1:1 conversation or a group room shared by the human owner and bots. */
export interface Room {
  id: string
  object: 'room'
  owner_id: string
  kind: 'dm' | 'group'
  name: string | null
  responder_mode: 'mentions' | 'lead' | 'everyone'
  lead_bot_id: string | null
  member_bot_ids: string[]
  /** The bot answering ordinary lines after a handoff; `null` uses the room mode. */
  active_bot_id: string | null
  /** True while one bot turn owns the room; new lines are queued, not answered in parallel. */
  busy: boolean
  /** The computer this chat uses instead of the bot's; absent or `null` uses the bot's. */
  computer?: RoomComputer | null
  /** `app`: a chat of the Ask Agentry button, over the app's own pages. Absent: a chat in Bot mode or a channel. */
  place?: RoomPlace
  created_at: string
  updated_at: string
}

/** Where a bot chat lives when it is not in Bot mode. The Agentry bot's tools depend on it. */
export type RoomPlace = 'app'

/** Who wrote a room line. The human owner is not a member row. */
export type RoomMessageAuthor = { kind: 'you' } | { kind: 'bot'; bot_id: string }

/** Kinds of line kept in a room transcript. */
export type RoomMessageRole = 'user' | 'assistant' | 'system' | 'activity' | 'approval' | 'app' | 'files' | 'site'

/** A file the user sent with a room line. */
export interface RoomFile {
  id: string
  name: string
  media_type: string
  bytes: number
  /** Sent again with an edited line: the chat already has it, so it is not attached twice. */
  carried?: true
}

/** The Agentry page a room line was sent from; `path` is the address inside the app. */
export interface RoomPage {
  path: string
  title?: string
}

/**
 * The screen the person has open beside the chat, chosen for the bot to work on: the bot's own desktop, or a window that
 * they share from their own computer. `computer`: that computer itself, all of it.
 */
export type RoomScreen = { kind: 'desktop' } | { kind: 'computer'; computer: string } | { kind: 'window'; window: string; title?: string; computer?: string }

/** One durable line in a room transcript. */
export interface RoomMessage {
  id: string
  object: 'room.message'
  room_id: string
  author: RoomMessageAuthor
  role: RoomMessageRole
  /**
   * On an `app` line: JSON `{ app_id, title, kind, html }` of a mini app the bot showed (`show_app`).
   * On a `files` line: JSON `{ files: [{ path, description? }] }` the bot delivered (`present`).
   * On a `site` line: the `publish_site` result.
   */
  text: string
  session_id: string | null
  /** Source item id in the room session, used to reconcile a stored reply with a live stream. */
  item_id?: string
  /** The user line this bot line answers; keeps the reply above lines queued during its turn. */
  reply_to?: string
  /** On an `approval` line: the action asked, and how it ended once it has. */
  action?: { id: string; status?: 'approved' | 'denied' | 'answered' | 'skipped' | 'cancelled'; answer?: string }
  /** On a user line: the files sent with it (`text` may then be empty). */
  files?: RoomFile[]
  /** On a user line: the page it was sent from. */
  page?: RoomPage
  /** On a user line: the screen that was chosen when it was sent. */
  screen?: RoomScreen
  /** A rewind took it back. */
  taken_back?: true
  /** Read-time annotation: the line is waiting in the room queue (never stored on the record). */
  queued?: boolean
  created_at: string
}

/** One follow-up line waiting for the room's next turn. */
export interface RoomQueueEntry {
  id: string
  room_id: string
  message_id: string
  /** Transcript position of the message, so same-millisecond lines keep their order. */
  position: number
  created_at: string
}

/** Body for `POST /v1/agents`. */
export interface CreateAgentParams {
  /** Required unless `runs_on` names an outside agent, whose default model null (or absent) is. */
  model: string | null
  name?: string | null
  description?: string
  instructions?: string | null
  metadata?: Record<string, string> | null
  tools?: OAIToolConfig[] | null
  /** Agentry extension: Composio app grants; absent or `null` is unrestricted (legacy `metadata.connectors` still read). */
  apps?: AgentAppGrants | null
  /** Agentry extension: `ask` (default) approves each write on the user's behalf; `auto` does not ask. */
  send_policy?: 'ask' | 'auto' | null
  /** Agentry extension: how much the agent may do without asking; absent is `ask`. See `ApprovalMode`. */
  approval_mode?: ApprovalMode
  /** Agentry extension: remembered approvals ("Always allow"), at most 50 keys such as `cmd:ls -la`, `composio:GMAIL_SEND_EMAIL`, `tool:agent_update`. */
  always_allow?: string[]
  /** Agentry extension: when true the agent does not write code: its file-writing and command tools are removed and it hands coding to the coding tool the owner chose ("Hand over all coding"); absent is false. */
  hand_over_coding?: boolean
  /** Agentry extension: the coding tool that is this agent's or bot's brain (`{ tool, model? }`, for example `{ tool: 'codex', model: null }`; a null model is the tool's own); every plain message goes to it as `@tool message`. Absent or null: Agentry's own loop. */
  brain?: { tool: string; model?: string | null } | null
  /** Agentry extension: the outside agent this one runs on (`<provider>/<id>` from `GET /agents/harnesses`); `model` is then that agent's own model, null for its default. Null: Agentry's own loop on purpose. Absent: not chosen. Not together with `brain`. */
  runs_on?: string | null
  /** Agentry extension: skill selection; see `AgentSkillSelection`. */
  skills?: AgentSkillSelection | null
  /** Agentry extension: the web browser (Playwright MCP, sandbox chats only); absent or `null` is auto: the browser when the chat's sandbox has it (server default `browser.default`). */
  browser?: boolean | null
  /** Agentry extension: this computer's screen (desktop app, chats on This computer only): true lets the agent see and act in the person's apps, asked first in each chat. Absent or `null` is off. */
  screen?: boolean | null
  /** Agentry extension: the person's own computers, by the windows they share in Agentry Link: `look` reads them, `use` also clicks and types. Asked first in each chat. Absent, `null` or `off`: no such tools. */
  computers?: 'off' | 'look' | 'use' | null
  /** Agentry extension: learning from chats (skills and notes the agent proposes); absent is everything off. Needs the server's self-learning plugin. */
  learning?: AgentLearning | null
  host_tools?: OAIHostToolsConfig | null
  /** Agentry extension: tool groups to change from the preset or server default; on update, supplied groups merge into the stored ones and `null` clears them all. */
  tool_groups?: ToolGroupModes | null
  /** Agentry extension: Agentry preset id (a shipped one such as `general` or one of the owner's `preset_...`); `null` returns to the server default. */
  preset?: string | null
  /** Agentry extension: ids (`mcps_...`) of the owner's registry MCP servers (`GET /v1/agents/mcp_servers`) this agent uses, mounted like inline `type: "mcp"` tools; at most 20. On update the list sent replaces the stored one (`[]` or `null` clears it). */
  mcp_servers?: string[] | null
  multi_agent?: OAIMultiAgentConfig | null
  /** Agentry extension: saved agents this one may delegate to. */
  delegation?: AgentDelegation
  reasoning?: OAIReasoningConfig | null
  service_tier?: ServiceTier | null
  text?: OAITextConfig | null
}

/** Body for `POST /v1/agents/{agent_id}`. Omitted fields keep their saved values. */
export interface UpdateAgentParams {
  model?: string | null
  name?: string | null
  description?: string
  instructions?: string | null
  metadata?: Record<string, string> | null
  tools?: OAIToolConfig[] | null
  /** Agentry extension: Composio app grants; absent or `null` is unrestricted (legacy `metadata.connectors` still read). */
  apps?: AgentAppGrants | null
  /** Agentry extension: `ask` (default) approves each write on the user's behalf; `auto` does not ask. */
  send_policy?: 'ask' | 'auto' | null
  /** Agentry extension: how much the agent may do without asking; absent is `ask`. See `ApprovalMode`. */
  approval_mode?: ApprovalMode
  /** Agentry extension: remembered approvals ("Always allow"), at most 50 keys such as `cmd:ls -la`, `composio:GMAIL_SEND_EMAIL`, `tool:agent_update`. */
  always_allow?: string[]
  /** Agentry extension: when true the agent does not write code: its file-writing and command tools are removed and it hands coding to the coding tool the owner chose ("Hand over all coding"); absent is false. */
  hand_over_coding?: boolean
  /** Agentry extension: the coding tool that is this agent's or bot's brain (`{ tool, model? }`, for example `{ tool: 'codex', model: null }`; a null model is the tool's own); every plain message goes to it as `@tool message`. Absent or null: Agentry's own loop. */
  /** On update, the string `default` removes the agent's own choice, so it follows the owner's default brain again. */
  brain?: { tool: string; model?: string | null } | 'default' | null
  /** Agentry extension: the outside agent this one runs on (`<provider>/<id>` from `GET /agents/harnesses`); `model` is then that agent's own model, null for its default. Null: Agentry's own loop on purpose. `'default'` removes the choice; omitted keeps it. Not together with `brain`. */
  runs_on?: string | null
  /** Agentry extension: skill selection; see `AgentSkillSelection`. */
  skills?: AgentSkillSelection | null
  /** Agentry extension: the web browser (Playwright MCP, sandbox chats only); absent or `null` is auto: the browser when the chat's sandbox has it (server default `browser.default`). */
  browser?: boolean | null
  /** Agentry extension: this computer's screen (desktop app, chats on This computer only): true lets the agent see and act in the person's apps, asked first in each chat. Absent or `null` is off. */
  screen?: boolean | null
  /** Agentry extension: the person's own computers, by the windows they share in Agentry Link: `look` reads them, `use` also clicks and types. Asked first in each chat. Absent, `null` or `off`: no such tools. */
  computers?: 'off' | 'look' | 'use' | null
  /** Agentry extension: learning from chats (skills and notes the agent proposes); absent is everything off. Needs the server's self-learning plugin. */
  learning?: AgentLearning | null
  host_tools?: OAIHostToolsConfig | null
  /** Agentry extension: tool groups to change from the preset or server default; on update, supplied groups merge into the stored ones and `null` clears them all. */
  tool_groups?: ToolGroupModes | null
  /** Agentry extension, only for the crowned Agentry bot: the same as `tool_groups`, for its chats behind the Ask Agentry button. Absent: those follow `tool_groups`. On update the map sent replaces the stored one; `null` follows `tool_groups` again. */
  app_tool_groups?: ToolGroupModes | null
  /** Agentry extension: Agentry preset id (a shipped one such as `general` or one of the owner's `preset_...`); `null` returns to the server default. */
  preset?: string | null
  /** Agentry extension: ids (`mcps_...`) of the owner's registry MCP servers (`GET /v1/agents/mcp_servers`) this agent uses, mounted like inline `type: "mcp"` tools; at most 20. On update the list sent replaces the stored one (`[]` or `null` clears it). */
  mcp_servers?: string[] | null
  multi_agent?: OAIMultiAgentConfig | null
  /** Agentry extension: saved agents this one may delegate to. */
  delegation?: AgentDelegation
  reasoning?: OAIReasoningConfig | null
  service_tier?: ServiceTier | null
  text?: OAITextConfig | null
}

/** Self-hosted executor environment. */
export interface OAISelfHostedEnvironment {
  type: 'self_hosted'
  id?: string
  workspace_directory?: string
  capability_directories?: string[]
  remote_url?: string
}

/** No sandbox; the session still requires a Host workspace cwd. */
export interface OAINoneEnvironment {
  type: 'none'
}

/**
 * A hosted environment, as the OpenAI Agents API defines it: an optional
 * `environment_template_id` plus inline template fields (`files`, `env`, `network`,
 * `packages`, `plugins`, `skills`, `setup_commands`, `capability_directories`) and our
 * `provider` and `image` extensions. With a template id or any inline field the gateway
 * provisions an environment through a sandbox provider; a bare `{ type: 'openai_hosted' }`
 * provisions nothing and uses the session's default workspace under the `workspaces` root.
 */
export interface OAIOpenAIHostedEnvironment {
  type: 'openai_hosted'
  environment_template_id?: string
  [field: string]: unknown
}

/** Environment accepted on session create. */
export type OAIEnvironmentConfig =
  | OAINoneEnvironment
  | OAISelfHostedEnvironment
  | OAIOpenAIHostedEnvironment
  | OAILocalEnvironment
  | OAISandboxEnvironment
  | OAISandboxSessionEnvironment

/** Approval level: `ask` asks as today, `edits` also lets file reads and edits in the workspace through, `full` asks only for the always-ask items. */
export type ApprovalMode = 'ask' | 'edits' | 'full'

/** Action the application must complete before work can continue. */
export type OAIRequiredAction =
  | {
    type: 'function_call'
    name: string
    arguments: Record<string, unknown>
    turn_id: string
    call_id: string
  }
  | {
    type: 'environment_connection'
    environment_id: string
  }
  | {
    type: 'approval'
    /** Answer with `agent.session.input.approval_response` and this id. */
    id: string
    kind: 'sandbox_escalation' | 'user_question' | 'tool_approval'
    prompt: string
    /** `["approve","deny"]` for an approval; the option labels of a single question, else `[]`. */
    options: string[]
    /** Tool the request is about (approvals only). */
    tool_name?: string
    /** Tool call the request is about, when known (approvals only). */
    call_id?: string
    /** Full question items for a multi-question request (`user_question` only). */
    questions?: AskUserQuestionItem[]
    /** Set when a subagent of this session asked (its Host session id, as in `/subagents`). */
    subagent_id?: string
    /** Set when a run of an agent such as Claude Code asked (its run id): it works outside the chat's own turns. */
    run_id?: string
    /** Whether "Always allow" can remember this request (false for always-ask items and questions). */
    can_remember?: boolean
    /** What "Always allow" would remember (`cmd:<command>`, `composio:<SLUG>`, `tool:<name>`); absent when `can_remember` is false. */
    remember_key?: string
  }

/** Durable session resource. */
export interface OAIAgentSession {
  id: string
  object: 'agent.session'
  created_at: number
  last_active_at: number
  status: SessionStatus
  error: string | null
  metadata: Record<string, string>
  vault_ids: string[]
  /** Project this chat belongs to; `null` means unfiled. */
  project_id: string | null
  agent: OAIAgent
  environment: OAIEnvironmentConfig
  required_actions: OAIRequiredAction[]
  usage: OAITokenUsage | null
  /** Agentry extension: the effective approval level (this chat's own override, else the agent's or bot's). */
  approval_mode?: ApprovalMode
  /** Agentry extension, single-session read only: the mode of every tool group this chat gets. */
  tool_groups?: Record<string, ToolMode>
  /** Agentry extension, single-session read only: estimated tokens of this chat's tool list (characters / 4 over the tool schemas Agentry knows; tools it has no schema for are not counted). */
  tool_tokens?: number
}

/**
 * Resolved session setup stored on the session index row: what a restart needs
 * to rebuild the agent. It holds no conversation content.
 */
export interface SessionConfig {
  agent: OAIAgent
  environment: OAIEnvironmentConfig
  metadata: Record<string, string>
  vault_ids: string[]
  /** Mirrors `SessionIndexRow.projectId` so the live projection can show moves; absent on older rows. */
  project_id?: string | null
}

/**
 * Inline or overlay agent fields on session create. With no `agent_id`, no `model` and no `runs_on`, the chat runs where
 * the owner's default says, else on the server's default model.
 */
export type SessionAgentParams = Omit<CreateAgentParams, 'model'> & { model?: string | null }

/** Body for `POST /v1/agents/sessions`. */
export interface CreateSessionParams {
  /** Inline agent configuration, or field overrides when `agent_id` is also set. */
  agent?: SessionAgentParams
  /** Saved agent id from `POST /v1/agents`. */
  agent_id?: string
  environment?: OAIEnvironmentConfig
  /** Project to attach the new chat to; absent or `null` leaves it unfiled. */
  project_id?: string | null
  metadata?: Record<string, string> | null
  vault_ids?: string[]
  input?: string | OAIInputMessage[]
  stream?: boolean
  /** Agentry extension: tool groups for this chat only, over the agent's own; a group not named keeps the agent's mode. */
  tool_groups?: ToolGroupModes | null
  /** Agentry extension: start this chat from another Agentry preset; the agent's own preset and group changes are not used for it. */
  preset?: string | null
  /** Agentry extension: the registry MCP servers this chat uses, replacing the agent's list for this chat only (`[]` for none). */
  mcp_servers?: string[] | null
}

/**
 * Body for `POST /v1/agents/sessions/{session_id}`.
 *
 * Only `model`, `reasoning.effort`, `service_tier`, `metadata`, and `project_id` may change.
 * `agent` and `reasoning` merge supplied fields; `metadata` replaces the map;
 * `metadata_merge` (Agentry) merges keys into it.
 */
export interface UpdateSessionParams {
  agent?: {
    model?: string | null
    /** Only the value the chat already has: a chat stays where it runs. */
    runs_on?: string | null
    /** Another brain for a chat whose brain answers in the chat itself (`brain.in_chat`); null is Agentry's own loop. */
    brain?: { tool: string; model?: string | null } | null
    reasoning?: { effort?: ReasoningEffort | null }
    service_tier?: ServiceTier | null
  }
  metadata?: Record<string, string> | null
  /** Move the chat into a Project, or `null` to make it unfiled. Archived and foreign ids are refused. */
  project_id?: string | null
  /**
   * Agentry extension: change single metadata keys without replacing the map.
   * A `null` value deletes the key. Applied after `metadata` when both are sent.
   */
  metadata_merge?: Record<string, string | null>
}

/** One cycle of work inside a session. */
export interface OAITurn {
  id: string
  object: 'agent.session.turn'
  session_id: string
  agent_id: string
  status: TurnStatus
  created_at: number
  started_at?: number | null
  completed_at?: number | null
  subagent_id?: string | null
  error?: { code: string; message: string } | null
  usage?: OAITokenUsage | null
  /** Agentry extension: a rewind took this turn back. */
  taken_back?: true
}

/** Text part on a message item. */
export interface OAITextContentPart {
  type: 'input_text' | 'output_text'
  text: string
}

/**
 * File part on a user message item, in the order the user sent it (after the `input_text` part).
 * `file_id` is absent when the file was not uploaded through `POST /agents/files` (or its row is gone); the
 * part then shows name and size only and has no content link.
 */
export interface OAIInputFilePart {
  type: 'input_image' | 'input_file'
  /** Id for `GET /agents/files/{file_id}/content`. */
  file_id?: string
  filename: string
  bytes: number
  media_type: string
  /** Pixel size of the stored image (`input_image` only). */
  width?: number
  height?: number
  /** Internal: DSH attachment id used to resolve `file_id`; removed before items leave the API. */
  attachment_id?: string
}

/** Saved user or assistant message. */
export interface OAIMessageItem {
  /** Agentry extension: a rewind took it back; the model no longer has it. */
  taken_back?: true
  id: string
  type: 'message'
  role: 'user' | 'assistant'
  content: Array<OAITextContentPart | OAIInputFilePart>
  phase?: 'commentary' | 'final_answer' | null
  /** `schedule` for a prompt a scheduled task delivered; absent for messages the client sent. */
  source?: 'schedule'
  /** Task that delivered the message, when exactly one did. */
  schedule_id?: string
  status: ItemStatus
  turn_id: string
  /** Agentry extension: the assistant step (1-based within its turn) that produced it. */
  step?: number
  /** Agentry extension: token usage of the assistant step, when the provider reported it. */
  usage?: OAITokenUsage
  /** Agentry extension: see `OAIItemTiming`. */
  timing?: OAIItemTiming
  /** Agentry extension: a coding run's items only: the call (`call_id`) that started the agent's own helper this belongs to. */
  parent_call_id?: string
}

/**
 * Agentry extension: when the Session log recorded an item, in epoch
 * milliseconds. Each field is present only when the log has it: a running
 * tool call has no `completed_at_ms` yet.
 */
export interface OAIItemTiming {
  /** An assistant step: when the step started (its request was sent); a tool call: when it was called. */
  started_at_ms?: number
  /** An assistant step: its first streamed token. */
  first_token_at_ms?: number
  /** When the item was finished: the reply settled, the tool answered, the message was logged. */
  completed_at_ms?: number
}

/** Saved function call. */
export interface OAIFunctionCallItem {
  /** Agentry extension: a rewind took it back; the model no longer has it. */
  taken_back?: true
  id: string
  type: 'function_call'
  name: string
  call_id: string
  arguments: Record<string, unknown> | string
  status: ToolCallStatus
  turn_id: string
  /** Agentry extension: the assistant step that called it. */
  step?: number
  /** Agentry extension: see `OAIItemTiming`. */
  timing?: OAIItemTiming
  /** Agentry extension: a coding run's items only: the call (`call_id`) that started the agent's own helper this belongs to. */
  parent_call_id?: string
}

/** Saved function-call result. */
export interface OAIFunctionCallOutputItem {
  /** Agentry extension: a rewind took it back; the model no longer has it. */
  taken_back?: true
  id: string
  type: 'function_call_output'
  call_id: string
  output: string
  error?: string | null
  status: ToolCallStatus
  turn_id: string
  /** Agentry extension: a sign-in link for a connected app found in the output; clients show a Connect button. */
  connect_request?: ConnectRequest
  /** Agentry extension: images the tool returned (screenshots, `read_image`), in order; absent when there are none. */
  images?: OAIOutputImagePart[]
  /** Agentry extension: see `OAIItemTiming`. */
  timing?: OAIItemTiming
  /** Agentry extension: a coding run's items only: the call (`call_id`) that started the agent's own helper this belongs to. */
  parent_call_id?: string
}

/** Agentry extension: one image a tool returned, served by `GET /agents/files/{file_id}/content`. */
export interface OAIOutputImagePart {
  type: 'output_image'
  /** Id for `GET /agents/files/{file_id}/content`; the same in live and replayed items. */
  file_id?: string
  /** Display name, when the tool gave one. */
  filename?: string
  media_type: string
  bytes: number
  /** Pixel size of the stored image. */
  width?: number
  height?: number
}

/** Saved MCP tool call. */
export interface OAIMcpCallItem {
  /** Agentry extension: a rewind took it back; the model no longer has it. */
  taken_back?: true
  id: string
  type: 'mcp_call'
  server_label: string
  name: string
  arguments: Record<string, unknown>
  output?: unknown
  error?: string | null
  status: ToolCallStatus
  turn_id: string
}

/** Saved shell or terminal command. */
export interface OAICommandExecutionItem {
  /** Agentry extension: a rewind took it back; the model no longer has it. */
  taken_back?: true
  id: string
  type: 'command_execution'
  command: string
  cwd?: string
  exit_code?: number
  output?: string
  duration_ms?: number
  status: ToolCallStatus
  turn_id: string
  /** Agentry extension: the assistant step that called it. */
  step?: number
  /** Agentry extension: see `OAIItemTiming`. */
  timing?: OAIItemTiming
}

/**
 * Saved result of a Host slash command (`/compact`, `/goal`, ...). Human-only
 * output: it never reaches the model. A command that ran between turns has
 * `turn_id: null`.
 */
export interface OAISlashCommandItem {
  /** Agentry extension: a rewind took it back; the model no longer has it. */
  taken_back?: true
  /** `item_cmd_<seq of the command's run event>`. */
  id: string
  type: 'slash_command'
  /** Pairs the command's `command/run` and `command/done` log events. */
  command_id: string
  /** Command name without the leading slash. */
  name: string
  /** Text after the name, when the command recorded it. */
  args?: string
  /** `completed` for a success result, `failed` for an error result. */
  status: 'completed' | 'failed'
  /** The handler's output or error text. */
  text?: string
  /** Turn the command ran inside, or `null` when it ran between turns. */
  turn_id: string | null
}

/** Saved reasoning summary. */
export interface OAIReasoningItem {
  /** Agentry extension: a rewind took it back; the model no longer has it. */
  taken_back?: true
  id: string
  type: 'reasoning'
  summary?: Array<{ type: 'summary_text'; text: string }>
  status: ItemStatus
  turn_id: string
  /** Agentry extension: the assistant step that produced it. */
  step?: number
  /** Agentry extension: see `OAIItemTiming`. */
  timing?: OAIItemTiming
}

/** One saved session item. */
export type OAISessionItem =
  | OAIMessageItem
  | OAIFunctionCallItem
  | OAIFunctionCallOutputItem
  | OAIMcpCallItem
  | OAICommandExecutionItem
  | OAIReasoningItem
  | OAISlashCommandItem

/** User, assistant, or system input message. */
export interface OAIInputMessage {
  role: 'user' | 'assistant' | 'system'
  content?: OAIInputPart[]
}

/**
 * One input part. `input_text` carries `text`. `input_image` and `input_file` carry `file_id` of a file uploaded with
 * `POST /agents/files`; `image_url`, `file_data`, and `file_url` are rejected with 400 `unsupported_content_part`.
 */
export interface OAIInputPart {
  type: string
  text?: string
  /** Id of a staged file (`input_image`, `input_file`). */
  file_id?: string
  /** Accepted by OpenAI, rejected here. */
  image_url?: unknown
  /** Accepted by OpenAI, rejected here. */
  file_data?: unknown
  /** Accepted by OpenAI, rejected here. */
  file_url?: unknown
  /** Ignored; the stored name is used. */
  filename?: string
  /** Ignored. */
  detail?: string
}

/** Submit a follow-up or steering message. */
export interface OAISendMessageInputEvent {
  type: 'agent.session.input.message'
  input: OAIInputMessage[]
  /** Switch the session model from the next model step, before this message is queued. */
  model?: string
  /** Switch the reasoning effort from the next model step; with `model` omitted the current model is kept. */
  reasoning?: { effort?: ReasoningEffort | null }
  /** Agentry extension: go back to before this message of yours, then send. */
  rewind?: OAIRewind
}

/** Agentry extension: which message to go back to, and what happens to the files changed since. */
export interface OAIRewind {
  item_id: string
  /** Put back the files the taken-back answers changed. */
  restore_files?: boolean
  /** Also the files that changed again since. */
  force?: boolean
}

/** Answer a pending `approval` required action. */
export interface OAIApprovalResponseInputEvent {
  type: 'agent.session.input.approval_response'
  /** `id` of the `approval` required action. */
  id: string
  decision: 'approve' | 'deny' | 'answer'
  /** With `approve`: also remember the action ("Always allow") for the chat's agent or bot; ignored when the request has `can_remember: false`. */
  remember?: boolean
  /** For `answer`: `{ selected, custom? }` (one question) or `{ answers: [{ id, selected, custom? }] }`. */
  payload?: unknown
}

/** Cancel the active turn. */
export interface OAICancelInputEvent {
  type: 'agent.session.input.cancel'
}

/** Return a custom function result (legacy Agents API input name). */
export interface OAIFunctionCallOutputInputEvent {
  type: 'agent.session.input.function_call_output'
  turn_id?: string
  call_id: string
  output: unknown
}

/**
 * Return a custom function result (current Agents API input name).
 *
 * Official docs: https://developers.openai.com/api/docs/guides/agents-api/tools/functions
 */
export type OAIToolResultInputEvent =
  | {
    type: 'agent.session.input.tool_result'
    turn_id: string
    call_id: string
    success: true
    output: unknown
  }
  | {
    type: 'agent.session.input.tool_result'
    turn_id: string
    call_id: string
    success: false
    error: string
  }

/** Input event accepted by `POST /v1/agents/sessions/{session_id}/events`. */
export type OAIInputEvent =
  | OAISendMessageInputEvent
  | OAICancelInputEvent
  | OAIFunctionCallOutputInputEvent
  | OAIToolResultInputEvent
  | OAIApprovalResponseInputEvent

/** Body for `POST /v1/agents/sessions/{session_id}/events`. */
export interface PostSessionEventsBody {
  events?: OAIInputEvent[]
}

/** Output event written on the session SSE stream. */
/** Ephemeral: a review of this chat proposed a skill or note for its agent (`status: 'active'` when the agent auto-approves). */
export interface OAILearningProposedEvent {
  type: 'agent.session.learning.proposed'
  event_id: string
  session_id: string
  agent_id: string
  kind: 'skill' | 'note'
  /** The skill's name; skills only. */
  name?: string
  /** At most 120 characters. */
  preview: string
  status: 'pending_review' | 'active'
}

export type OAISessionEvent =
  | { type: 'agent.session.created'; event_id: string; session: OAIAgentSession }
  | { type: 'agent.session.idle'; event_id: string; session: OAIAgentSession }
  | { type: 'agent.session.in_progress'; event_id: string; session: OAIAgentSession }
  | { type: 'agent.session.requires_action'; event_id: string; session: OAIAgentSession }
  | { type: 'agent.session.failed'; event_id: string; session: OAIAgentSession }
  | { type: 'agent.session.turn.created'; event_id: string; session_id: string; turn: OAITurn }
  | { type: 'agent.session.turn.in_progress'; event_id: string; session_id: string; turn: OAITurn }
  | { type: 'agent.session.turn.completed'; event_id: string; session_id: string; turn_id: string; turn: OAITurn; usage?: OAITokenUsage | null }
  | { type: 'agent.session.turn.failed'; event_id: string; session_id: string; turn_id: string; turn: OAITurn; usage?: OAITokenUsage | null }
  | { type: 'agent.session.turn.cancelled'; event_id: string; session_id: string; turn_id: string; turn: OAITurn; usage?: OAITokenUsage | null }
  | { type: 'agent.session.turn.item.added'; event_id: string; session_id: string; turn_id: string; item: OAISessionItem }
  | { type: 'agent.session.turn.item.done'; event_id: string; session_id: string; turn_id: string; item: OAISessionItem }
  | { type: 'agent.session.item.done'; event_id: string; session_id: string; turn_id: string | null; item: OAISlashCommandItem }
  | { type: 'agent.session.turn.output_text.delta'; event_id: string; item_id: string; output_index: number; content_index: number; session_id: string; turn_id: string; delta: string }
  | { type: 'agent.session.turn.output_text.done'; event_id: string; item_id: string; output_index: number; content_index: number; session_id: string; turn_id: string; text: string }
  | OAIRewoundEvent
  | { type: 'error'; event_id: string; session_id?: string; error: { message: string; type?: string; code?: string } }
  | { type: 'agent.session.subagent.created'; event_id: string; session_id: string; subagent: OAISubagent }
  | { type: 'agent.session.subagent.updated'; event_id: string; session_id: string; subagent: OAISubagent; turn: OAITurn }
  | { type: 'agent.session.subagent.closed'; event_id: string; session_id: string; subagent: OAISubagent }
  | { type: 'agent.session.subagent.item.added'; event_id: string; session_id: string; subagent_id: string; turn_id: string; item: OAISessionItem & { subagent_id: string } }
  | { type: 'agent.session.subagent.item.done'; event_id: string; session_id: string; subagent_id: string; turn_id: string; item: OAISessionItem & { subagent_id: string } }
  /** Live only: what the agent that answers the chat is writing now, whole each time; empty when it is saved. `doing`: what it does before that is a step. */
  | { type: 'agent.session.writing'; event_id: string; session_id: string; text: string; doing?: { kind: 'thinking'; /** The newest line of the thought. */ line?: string } | { kind: 'tool'; name: string } }
  | { type: 'agent.session.job.updated'; event_id: string; session_id: string; job: OAIJob }
  | OAILearningProposedEvent
  | { type: 'agent.session.job.removed'; event_id: string; session_id: string; job_id: string }
  | OAIApprovalAutoEvent
  | OAIToolCallDeltaEvent

/** Agentry extension: the chat went back to before the message `item_id`; `item_ids` and `turn_ids` are what was taken back. */
export interface OAIRewoundEvent {
  type: 'agent.session.rewound'
  event_id: string
  session_id: string
  item_id: string
  item_ids: string[]
  turn_ids: string[]
}

/**
 * Ephemeral: a piece of the raw JSON arguments of a `show_app` call while the model writes it. `offset` is the string
 * length already sent for this `call_id`.
 */
export type OAIToolCallDeltaEvent = ToolCallDelta & { event_id: string }

/** Ephemeral: a tool call was allowed without asking, by the chat's approval level or an "Always allow" entry. */
export interface OAIApprovalAutoEvent {
  type: 'agent.session.approval.auto'
  event_id: string
  session_id: string
  approval_id: string
  tool_name: string
  call_id?: string
  /** What would have been asked. */
  prompt: string
  decided_by: 'level' | 'always_allow'
  /** Set when a subagent of this session made the call. */
  subagent_id?: string
}

/** Output retained for one background job (`output` on `agent.session.job`). */
export interface OAIJobOutput {
  /** The newest retained output, stdout, stderr and log chunks in arrival order. */
  text: string
  /** Whole-stream bytes written so far. */
  total_bytes: number
  /** Whether earlier output is not included (cut to the route's bound or dropped by retention). */
  truncated: boolean
}

/** A DSH background job owned by a session (`ctx.jobs`), for example a `run_in_background` shell command. */
export interface OAIJob {
  id: string
  object: 'agent.session.job'
  session_id: string
  /** Producer kind: `bash`, `workflow`, ... */
  kind: string
  /** The producer's label: the command for shell jobs. */
  command: string
  status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  /** Live progress line while running, terminal reason once settled (`exit code: 0`). */
  detail: string | null
  /** Exit code parsed from a completed shell job's detail; null otherwise. */
  exit_code: number | null
  /** Epoch seconds, like every other `*_at` on this API. */
  started_at: number
  finished_at: number | null
  /** Absent on stream events. */
  output?: OAIJobOutput
}

/** A Host child session observed under an Agents API session (`/subagents`). Turns and items stay on their own routes. */
export interface OAISubagent {
  id: string
  object: 'agent.session.subagent'
  session_id: string
  parent_session_id: string
  status: 'active' | 'closed'
  created_at: number
  closed_at?: number
  /** Model of the subagent's latest model request, from its Session log; `null` before its first request. */
  model: string | null
  /** Agentry extension: display name of an external helper (`Claude Code`), which has no child Session. */
  name?: string
  /** Agentry extension: the external provider behind the helper (`claude-code`). */
  provider?: string
  /** Agentry extension: CLI session id used by `claude --resume`, when the CLI was spawned. */
  transcript_id?: string
  /** Agentry extension, coding runs only: the whole task the tool was given. */
  task?: string
  /** Agentry extension, coding runs only: the user sent the task straight to the tool, so it is also their message. */
  direct?: boolean
  /** Agentry extension, coding runs: the tool is the chat's brain, so the run is the reply itself. */
  brain?: boolean
  /** Agentry extension, coding runs: the run has used the chat's browser. */
  used_browser?: boolean
  /** Agentry extension, coding runs only: the run's own status word (`status` stays `active` or `closed`). */
  run_status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
  /** Agentry extension, coding runs only: why it did not complete; `null` when it completed, was stopped or still runs. */
  failure?: 'limit' | 'signed_out' | 'lost_session' | 'timeout' | 'other' | null
  /** Agentry extension, coding runs only: tokens and the tool's own cost estimate; `null` when the tool reported none. */
  usage?: { input_tokens: number; output_tokens: number; cached_tokens: number; cost_estimate_usd: number | null } | null
  /** Agentry extension, coding runs only: plan windows the tool reported during the run; empty when none. */
  plan?: Array<{ window: 'five_hour' | 'weekly' | 'other'; label: string; used: number | null; resets_at: number | null; status: 'ok' | 'warning' | 'reached' }>
  /** Agentry extension, coding runs only: files the run changed, with lines added and removed. */
  changes?: Array<{ path: string; added: number; removed: number }>
  /** Agentry extension, coding runs only: web pages (HTML files) the run wrote and did not hand over itself, relative to the workspace. */
  pages?: string[]
}

/** Local calendar time of an `at` timing. */
export interface ScheduleLocalAt {
  /** Four-digit ISO calendar date. */
  date: string
  /** Local wall-clock time `HH:mm[:ss[.SSS]]`. */
  time: string
  /** Explicit UTC or IANA zone. */
  time_zone: string
}

/**
 * When a scheduled task runs: DSH's tagged union, one member per `kind`. Input
 * and output use the same members; reads echo `at` as the UTC instant and
 * normalize `time` to `HH:mm:ss.SSS`.
 */
export type ScheduleTiming =
  | { kind: 'after'; after_seconds: number }
  | { kind: 'at'; at: string | ScheduleLocalAt }
  | { kind: 'every'; every_seconds: number }
  | { kind: 'daily'; daily: { time: string; time_zone: string } }
  | { kind: 'weekly'; weekly: { time: string; time_zone: string; weekdays: number[] } }
  | { kind: 'cron'; cron: { expression: string; time_zone: string } }
  | { kind: 'rrule'; rrule: string }

/** Lifecycle of a scheduled task. */
export type ScheduleStatus = 'active' | 'paused' | 'ended'

/** One delivery of a scheduled task into its session: an inbox receipt, not model completion. */
export interface AgentScheduleRun {
  /** UTC instant of the occurrence that was delivered. */
  scheduled_at: string
  /** UTC instant the session durably accepted the message. */
  delivered_at: string
  /** Id of the delivered message. */
  message_id: string
  /** Session that accepted the message. */
  session_id: string
}

/** A scheduled task (`/v1/agents/schedules`). */
export interface AgentSchedule {
  id: string
  object: 'agent.schedule'
  title: string
  prompt: string
  timing: ScheduleTiming
  status: ScheduleStatus
  /** UTC instant of the next occurrence; `null` unless `status` is `active`. */
  next_run_at: string | null
  created_at: string
  updated_at: string
  /** Equals `updated_at`; send it back as `revision` to detect a concurrent edit. */
  revision: string
  /** Session that receives each run. */
  session_id: string
  /** Tell the owner in their paired channels when a run finishes. */
  notify_on_finish: boolean
  /** A run is queued or executing in the session. */
  running: boolean
  last_run: AgentScheduleRun | null
}

/** Body of `POST /v1/agents/schedules`. */
export interface CreateScheduleParams {
  title: string
  prompt: string
  timing: ScheduleTiming
  /** Existing own session to deliver to; `agent_id`, `agent`, and `environment` are then ignored. */
  session_id?: string
  agent_id?: string
  agent?: SessionAgentParams
  environment?: OAIEnvironmentConfig
  /** Default false. */
  notify_on_finish?: boolean
}

/** Body of `POST /v1/agents/schedules/{schedule_id}`. */
export interface UpdateScheduleParams {
  title?: string
  prompt?: string
  timing?: ScheduleTiming
  notify_on_finish?: boolean
  /** `revision` the client read; a different stored value answers 409 `schedule_conflict`. */
  revision?: string
}

/** An Agentry preset: a named bundle of tool-group modes an agent starts from. Not a DSH agent preset (which picks the plugins a session mounts). */
export interface AgentryPreset {
  id: string
  object: 'agent.preset'
  name: string
  description: string
  /** Mode per group; a group not named follows the server default for the agent's kind. */
  tool_groups: ToolGroupModes
  /** Modes that differ by kind of agent (`agent`, `bot`, `builtin`), applied over `tool_groups`; set in server config only. */
  kind_groups?: Partial<Record<'agent' | 'bot' | 'builtin', ToolGroupModes>>
  /** `true` for the presets shipped in server config (`tools.presets`); read-only. */
  built_in: boolean
  created_at: number
  updated_at: number
}

/** What the last test of a registry MCP server found. */
export interface McpLastTest {
  ok: boolean
  tools_count: number
  /** Why it failed (`ok` false); the same codes as `POST /agents/mcp_servers/test`. */
  error?: { code: string; message: string; header?: string }
  /** Unix seconds. */
  at: number
}

/** One tool of a registry MCP server as last seen (a test or a chat start). */
export interface McpServerTool {
  name: string
  description: string | null
  /** Estimated tokens of the tool's schema, or `null` when unknown. */
  tokens: number | null
  /** Input schema, when the last test or chat start saw one. */
  parameters?: Record<string, unknown>
}

/** A registry MCP server as stored: the transport holds real header and env values, so it is redacted before it leaves the API. */
export interface McpServerRecord {
  id: string
  object: 'agent.mcp_server'
  server_label: string
  description: string | null
  transport: OAIMcpHttpTransport | OAIMcpStdioTransport
  allowed_tools: string[] | null
  required: boolean
  tools: McpServerTool[] | null
  last_test: McpLastTest | null
  /** The add-on (`addons/`) that brought it; its address, key and on/off follow that. */
  addon_id?: string
  /** Its add-on is switched off: kept, with who uses it, but no chat mounts it. */
  off?: true
  created_at: number
  updated_at: number
}
