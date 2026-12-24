/**
 * What the tools of each group cost: the schemas this API registers (read once by running each mount function on a
 * recording context with stand-in services), DSH's own tools from the Host catalog, and a fixed size for the Composio
 * search-and-run tools, whose schemas come from Composio at run time.
 *
 * Sizes use DSH's own token-meter heuristic (`estimateToolsTokens` of `@deepseek-ai/dsh-token-meter/estimate`: the
 * canonical tool-schema JSON in characters / 4 plus fixed framing). It is a heuristic, not a tokenizer: the real count
 * of a model request is in the turn's `usage`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { schemaTokens } from './tool-tokens.ts'
import { COMPOSIO_KEPT_TOOLS } from './composio-relay.ts'
import { APP_TOOLS, mountComposioAppTools } from './mount-composio-app-tools.ts'
import { mountAgentTools } from './mount-agent-tools.ts'
import { mountAgentryAppTools } from './mount-agentry-apps.ts'
import { mountAgentryTools } from './mount-agentry-tools.ts'
import { BOT_SETTINGS } from './bot-settings-tools.ts'
import { KANBAN_BOARD } from './kanban/tools.ts'
import { mountOnDemandTool } from './on-demand-tools.ts'
import { WORKFLOW_BUILDER } from './workflows/mcp.ts'
import { mountDelegation } from './delegation/tool.ts'
import { mountLearnTool } from './mount-learn-tool.ts'
import { mountPublish } from './mount-publish.ts'
import { mountRememberTool } from './mount-remember-tool.ts'
import { mountSandboxTools } from './mount-sandbox-tools.ts'
import { mountScheduleTools } from './mount-schedule-tools.ts'
import { mountSecretRequest } from './mount-secret-request.ts'
import { mountConvertFile } from './mount-convert-file.ts'
import { mountShowApp } from './mount-show-app.ts'
import { mountSessionSearchTool } from './self-learning-recall.ts'
import { mountSkillTools } from './skills/tools.ts'
import { TOOL_GROUPS, groupOfTool, type ToolMode } from './tool-groups.ts'

/** One tool as the model sees it. */
export interface CatalogTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** Sizes of the Composio tools the relay keeps (measured 2026-12-06; the real schemas arrive from Composio at run time). */
const COMPOSIO_TOKENS: Readonly<Record<string, number>> = {
  COMPOSIO_SEARCH_TOOLS: 1900,
  COMPOSIO_MULTI_EXECUTE_TOOL: 1200,
  COMPOSIO_GET_TOOL_SCHEMAS: 300,
}

/**
 * Estimated tokens of one tool schema (DSH's token-meter heuristic).
 * @param tool - the tool as sent to the model.
 */
export function toolTokens(tool: CatalogTool): number {
  return schemaTokens(tool)
}

let cached: Map<string, CatalogTool> | undefined

/** A context that records what is registered on it and ignores everything else a mount does. */
function recorder(into: Map<string, CatalogTool>): Context {
  const tools = {
    register: (definition: { name: string; description?: string; parameters?: Record<string, unknown> }) => {
      into.set(definition.name, { name: definition.name, description: definition.description ?? '', parameters: definition.parameters ?? {} })
      return () => {}
    },
    guard: () => () => {},
    get: () => undefined,
  }
  const ctx = { tools, on: () => () => {}, get: () => undefined }
  return ctx as unknown as Context
}

/**
 * The tools this API registers on a session's own scope, by name, as they read for a chat that has every one of them.
 * Built once per process; the descriptions of delegation tools list a stand-in target.
 */
export function ownToolCatalog(): ReadonlyMap<string, CatalogTool> {
  if (cached !== undefined) return cached
  const found = new Map<string, CatalogTool>()
  const ctx = recorder(found)
  const stub = {} as never
  const owner = 'catalog' as never
  mountAgentTools(ctx, { owner, store: stub, defaultModel: 'model' })
  mountAgentryTools(ctx, { owner, store: stub, sessionId: 'catalog', defaultModel: 'model', builtinAgentIds: new Set(), library: { builtin: async () => [], sources: async () => [], draft: stub }, describe: stub, moveChat: async () => false })
  for (const spec of [WORKFLOW_BUILDER, KANBAN_BOARD, BOT_SETTINGS]) mountOnDemandTool(ctx, spec, stub)
  mountAgentryAppTools(ctx, { owner, store: stub, sessionId: 'catalog', key: async () => undefined, url: '', watch: () => {}, reserved: async () => new Set(), isWrite: () => false, scope: 'bot' })
  mountSandboxTools(ctx, { owner, store: stub, provider: stub, provision: stub, destroy: stub, describe: stub })
  mountSkillTools(ctx, { owner, deps: stub, agentId: async () => undefined })
  mountShowApp(ctx, { store: stub, owner, sessionId: 'catalog', apps: async () => [], runner: stub })
  mountConvertFile(ctx, { runner: stub, workspace: stub })
  mountSecretRequest(ctx, { vault: stub, owner, agentId: 'catalog', sandbox: true })
  mountPublish(ctx, { service: stub, context: stub, reader: stub })
  mountRememberTool(ctx, { owner, store: stub, agentId: 'catalog' })
  mountSessionSearchTool(ctx, { store: stub, owner, agentId: 'catalog' })
  mountLearnTool(ctx, { owner, agentId: 'catalog', memory: true, autoApprove: false, service: () => undefined })
  mountDelegation(ctx, { targets: [{ kind: 'helper', id: 'helper', label: 'helper', aliases: [], description: 'Example helper', acceptsModel: true, start: stub }], list: stub, continueRun: stub, stop: stub })
  mountScheduleTools(ctx, {
    schedule: () => ({ deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }) }) as never,
    ownersOf: stub,
    owner,
  })
  mountComposioAppTools(ctx, { serverLabel: 'composio', grants: null })
  void APP_TOOLS
  cached = found
  return found
}

/** One row of a group's tool list. */
export interface GroupToolRow {
  name: string
  description: string | null
  /** Estimated tokens, or `null` when this API has no schema for the tool (a DSH tool the Host did not list). */
  tokens: number | null
  /** The tool's input schema (JSON Schema), or `null` when this API has none. */
  parameters: Record<string, unknown> | null
}

/**
 * Every tool of one group with its description and size.
 * @param groupId - a group id.
 * @param host - the Host catalog (DSH's own tools), when available.
 */
export function groupToolRows(groupId: string, host: ReadonlyMap<string, CatalogTool> = new Map()): GroupToolRow[] {
  const group = TOOL_GROUPS.find(candidate => candidate.id === groupId)
  if (group === undefined) return []
  const own = ownToolCatalog()
  return group.tools.map((name) => {
    const tool = own.get(name) ?? host.get(name)
    if (tool !== undefined) return { name, description: tool.description, tokens: toolTokens(tool), parameters: tool.parameters }
    const composio = name.startsWith('mcp__composio__') ? COMPOSIO_TOKENS[name.slice('mcp__composio__'.length)] : undefined
    return { name, description: composio === undefined ? null : 'Composio search-and-run tool (schema from Composio).', tokens: composio ?? null, parameters: null }
  })
}

/** What to size a chat's tool list by. */
export interface SizedList {
  /** Tool names in the fixed order (group order, then name). */
  tools: Array<{ name: string; group: string | null; description: string | null; tokens: number | null }>
  /** Sum of the known sizes. */
  tokens: number
}

/**
 * The tools of the groups that are loaded, in the fixed order (group order, then name), with sizes.
 * Tools no group governs are not listed (they come from the Host and the agent's own MCP servers).
 * @param modes - settled modes.
 * @param host - DSH's own tools.
 * @param hidden - tool names `host_tools` hides on top.
 */
export function sizeToolList(modes: Readonly<Record<string, ToolMode>>, host: ReadonlyMap<string, CatalogTool>, hidden: ReadonlySet<string> = new Set()): SizedList {
  const tools: SizedList['tools'] = []
  for (const group of TOOL_GROUPS) {
    if (modes[group.id] === 'off') continue
    const rows = groupToolRows(group.id, host).filter(row => !hidden.has(row.name))
    rows.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const { name, description, tokens } of rows) tools.push({ name, description, tokens, group: groupOfTool(name) ?? group.id })
  }
  return { tools, tokens: tools.reduce((sum, row) => sum + (row.tokens ?? 0), 0) }
}

/** The Composio names the relay keeps, in the group's own order. */
export const KEPT_COMPOSIO_TOOLS: readonly string[] = COMPOSIO_KEPT_TOOLS
