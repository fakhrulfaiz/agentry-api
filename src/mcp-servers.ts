/**
 * The owner's MCP server registry: servers added once and used by many agents, bots and chats.
 *
 * A registry entry is stored with its real header and env values (`{{vault.NAME}}` references stay as written until a
 * chat starts); wire answers mask them like an agent's inline `type: "mcp"` tools. An agent, bot or chat names entries
 * by id (`mcp_servers`); at chat start each id becomes the same `OAIMcpTool` an inline tool would be and goes through
 * the same mount (`mount-mcp-tools.ts`), so Vault references, `required` and `allowed_tools` behave identically.
 */
import { randomUUID } from 'node:crypto'
import type { OwnerId } from './auth/authenticator.ts'
import { isBotAgent } from './agent-kind.ts'
import { COMMAND_REFUSED, isCommand } from './host-commands.ts'
import { callMcpTool, testMcpServer, type McpCallResult, type McpTestResult } from './mcp-test.ts'
import { missingMessage, resolveTool } from './mcp-vault-refs.ts'
import { AgentsApiMcpConfigError, normalizeServerName, validateMcpTool } from './mount-mcp-tools.ts'
import { MASKED_SECRET, redactTool } from './redact.ts'
import type { Vault } from './secrets/vault.ts'
import type { Store } from './store/store.ts'
import type { McpServerRecord, McpServerTool, OAIAgent, OAIMcpTool } from './types.ts'

/** Most registry servers one owner may have. */
export const MCP_SERVER_LIMIT = 50
/** Most registry servers one agent, bot or chat may use. */
export const MCP_SERVERS_PER_AGENT = 20
const DESCRIPTION_MAX = 200
const ALLOWED_TOOLS_MAX = 200
/** Labels this API mounts itself; a registry server may not take them. */
const RESERVED_LABELS = ['browser', 'desktop']

/** A rejected registry input; `status` 409 means the label is taken. */
export class McpServerInputError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) {
    super(message)
    this.name = 'McpServerInputError'
  }
}

/** An agent or bot using a registry server. */
export interface McpUser { id: string; name: string; kind: 'agent' | 'bot' }

/** A registry server as sent: the transport redacted, plus who uses it. */
export type McpServerWire = Omit<McpServerRecord, 'transport'> & { transport: McpServerRecord['transport']; used_by: McpUser[] }

/** Every agent row of the owner, bots included (a bot is an agent row). */
export async function allAgents(store: Store, owner: OwnerId): Promise<OAIAgent[]> {
  const out: OAIAgent[] = []
  let after: string | undefined
  for (let page = 0; page < 20; page += 1) {
    const row = await store.agents.list(owner, { limit: 100, ...(after === undefined ? {} : { after }) })
    out.push(...row.data)
    after = row.last_id ?? undefined
    if (!row.has_more || after === undefined) break
  }
  return out
}

/** The registry servers of the owner, oldest first. */
export async function listServers(store: Store, owner: OwnerId): Promise<McpServerRecord[]> {
  return (await store.mcpServers.list(owner, { limit: MCP_SERVER_LIMIT * 2, order: 'asc' })).data
}

/** Who uses each registry server, by server id. */
export function usersOf(agents: readonly OAIAgent[]): Map<string, McpUser[]> {
  const out = new Map<string, McpUser[]>()
  for (const agent of agents) {
    for (const id of agent.mcp_servers ?? []) {
      const users = out.get(id) ?? []
      users.push({ id: agent.id, name: agent.name ?? agent.id, kind: isBotAgent(agent) ? 'bot' : 'agent' })
      out.set(id, users)
    }
  }
  // Same order whatever the store returned: by name, then id.
  for (const users of out.values()) users.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1))
  return out
}

/** A registry server as sent to a client. */
export function serverWire(record: McpServerRecord, users: readonly McpUser[]): McpServerWire {
  const { transport } = redactTool({ type: 'mcp', server_label: record.server_label, transport: record.transport }) as OAIMcpTool
  return { ...record, transport, used_by: [...users] }
}

/** Above either of these a server's tools are loaded when the model asks for them, instead of all at every chat start. */
const EAGER_TOOLS_MAX = 30
const EAGER_TOKENS_MAX = 3_000

/** The tools of a registry server that a chat may use, as last seen; `undefined` before any test or chat start. */
export function usableTools(record: McpServerRecord): McpServerTool[] | undefined {
  const allowed = record.allowed_tools === null ? undefined : new Set(record.allowed_tools)
  return record.tools?.filter(tool => allowed === undefined || allowed.has(tool.name))
}

/** Whether a chat gets a list of this server's tools, one line each, and loads the ones it needs (DSH's on-demand loading). */
export function loadsOnDemand(record: McpServerRecord): boolean {
  const tools = usableTools(record) ?? []
  return tools.length > EAGER_TOOLS_MAX || tools.reduce((sum, tool) => sum + (tool.tokens ?? 0), 0) > EAGER_TOKENS_MAX
}

/** About what the list of an on-demand server costs: DSH shows a name and up to 160 characters for each tool. */
export function catalogTokens(tools: readonly McpServerTool[]): number {
  return Math.ceil(tools.reduce((sum, tool) => sum + tool.name.length + 4 + Math.min((tool.description ?? '').trim().split('\n', 1)[0]!.length, 160), 400) / 4)
}

/** The inline-tool form of a registry server, for the one mount path. */
export function serverTool(record: McpServerRecord): OAIMcpTool {
  return {
    type: 'mcp',
    server_label: record.server_label,
    transport: record.transport,
    ...(record.allowed_tools === null ? {} : { allowed_tools: record.allowed_tools }),
    required: record.required,
  }
}

/**
 * Check a list of registry ids on an agent, bot or chat.
 * @param value - the supplied `mcp_servers`; `undefined` and `null` are fine (nothing set).
 * @returns an error message for a 400, or `undefined`.
 */
export async function validateMcpServerIds(store: Store, owner: OwnerId, value: unknown, field = 'mcp_servers'): Promise<string | undefined> {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || id === '')) return `${field} must be a list of MCP server ids`
  const ids = value as string[]
  if (new Set(ids).size !== ids.length) return `${field} lists a server twice`
  if (ids.length > MCP_SERVERS_PER_AGENT) return `${field} may name at most ${String(MCP_SERVERS_PER_AGENT)} servers`
  for (const id of ids) if (await store.mcpServers.get(owner, id) === undefined) return `${field}: unknown MCP server "${id}"; see GET /v1/agents/mcp_servers`
  return undefined
}

/** The entries behind an agent's ids, in the one deterministic mount order (by label, then id), unknown ids left out. */
export async function serversForMount(store: Store, owner: OwnerId, ids: readonly string[] | null | undefined): Promise<{ records: McpServerRecord[]; missing: string[] }> {
  const records: McpServerRecord[] = []
  const missing: string[] = []
  for (const id of new Set(ids ?? [])) {
    const record = await store.mcpServers.get(owner, id)
    if (record === undefined) missing.push(id)
    else if (!record.off) records.push(record)
  }
  records.sort((a, b) => (a.server_label < b.server_label ? -1 : a.server_label > b.server_label ? 1 : a.id < b.id ? -1 : 1))
  return { records, missing }
}

/** @returns the MCP servers that come with the owner's add-ons. */
export async function addonServerIds(store: Store, owner: OwnerId): Promise<string[]> {
  return (await store.mcpServers.list(owner, { limit: 100 })).data.filter(record => record.addon_id !== undefined).map(record => record.id)
}

/** The fields a create or update body may set, checked. */
interface Fields {
  server_label?: string
  description?: string | null
  transport?: McpServerRecord['transport']
  allowed_tools?: string[] | null
  required?: boolean
}

function parseFields(body: Record<string, unknown>, existing: McpServerRecord | undefined, reserved: readonly string[]): Fields {
  const out: Fields = {}
  if (body['server_label'] !== undefined || existing === undefined) {
    const label = body['server_label']
    if (typeof label !== 'string' || label.trim() === '') throw new McpServerInputError('server_label is required')
    if ([...RESERVED_LABELS, ...reserved].includes(label.toLowerCase())) throw new McpServerInputError(`server_label "${label}" is reserved`)
    try { normalizeServerName(label) } catch (error) { throw new McpServerInputError(error instanceof AgentsApiMcpConfigError ? error.message : 'server_label is invalid') }
    out.server_label = label
  }
  if (body['description'] !== undefined) {
    const description = body['description']
    if (description !== null && (typeof description !== 'string' || /[\r\n]/u.test(description) || description.length > DESCRIPTION_MAX)) throw new McpServerInputError(`description must be one line of at most ${String(DESCRIPTION_MAX)} characters, or null`)
    out.description = description === '' ? null : description
  }
  if (body['allowed_tools'] !== undefined) {
    const allowed = body['allowed_tools']
    if (allowed !== null && (!Array.isArray(allowed) || allowed.length > ALLOWED_TOOLS_MAX || allowed.some(name => typeof name !== 'string' || name === ''))) throw new McpServerInputError('allowed_tools must be a list of tool names or null')
    out.allowed_tools = allowed as string[] | null
  }
  if (body['required'] !== undefined) {
    if (typeof body['required'] !== 'boolean') throw new McpServerInputError('required must be true or false')
    out.required = body['required']
  }
  if (body['transport'] !== undefined || existing === undefined) {
    const transport = mergeMasked(body['transport'], existing?.transport)
    const probe: OAIMcpTool = { type: 'mcp', server_label: out.server_label ?? existing?.server_label ?? 'x', transport: transport as McpServerRecord['transport'] }
    const problem = validateMcpTool(probe, 0)
    if (problem !== undefined) throw new McpServerInputError(problem.replace(/^agent\.tools\[0\] \(mcp\): /u, ''))
    out.transport = transport as McpServerRecord['transport']
  }
  return out
}

/** A value sent back as the output mask keeps the stored value of the same header or env name; elsewhere it is an error. */
function mergeMasked(sent: unknown, stored: McpServerRecord['transport'] | undefined): unknown {
  if (sent === null || typeof sent !== 'object') return sent
  const transport = sent as Record<string, unknown>
  const key = transport['type'] === 'http' ? 'headers' : transport['type'] === 'stdio' ? 'env' : undefined
  const values = key === undefined ? undefined : transport[key]
  if (key === undefined || values === null || typeof values !== 'object') return sent
  const kept = stored !== undefined && stored.type === transport['type'] ? ((stored.type === 'http' ? stored.headers : stored.env) ?? {}) : {}
  const merged: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(values as Record<string, unknown>)) {
    if (value === MASKED_SECRET) {
      if (kept[name] === undefined) throw new McpServerInputError(`${key === 'headers' ? 'header' : 'env'} "${name}" is the redacted placeholder "${MASKED_SECRET}"; send the real value`)
      merged[name] = kept[name]
    } else merged[name] = value
  }
  return { ...transport, [key]: merged }
}

/** Another entry with the same label, or one that mounts under the same name. */
async function labelTaken(store: Store, owner: OwnerId, label: string, exceptId?: string): Promise<boolean> {
  const name = normalizeServerName(label)
  return (await listServers(store, owner)).some(other => other.id !== exceptId && normalizeServerName(other.server_label) === name)
}

/**
 * @param reserved - labels this server mounts itself (the Composio label).
 * @throws McpServerInputError for a bad body, a taken label (409) or the owner limit.
 */
export async function createServer(store: Store, owner: OwnerId, body: Record<string, unknown>, reserved: readonly string[]): Promise<McpServerRecord> {
  const fields = parseFields(body, undefined, reserved)
  if ((await listServers(store, owner)).length >= MCP_SERVER_LIMIT) throw new McpServerInputError(`MCP server limit reached (${String(MCP_SERVER_LIMIT)})`)
  if (await labelTaken(store, owner, fields.server_label!)) throw new McpServerInputError(`You already have an MCP server named "${fields.server_label!}"`, 409)
  const now = Math.floor(Date.now() / 1000)
  return await store.mcpServers.create(owner, {
    id: `mcps_${randomUUID().replaceAll('-', '')}`,
    object: 'agent.mcp_server',
    server_label: fields.server_label!,
    description: fields.description ?? null,
    transport: fields.transport!,
    allowed_tools: fields.allowed_tools ?? null,
    required: fields.required ?? false,
    tools: null,
    last_test: null,
    created_at: now,
    updated_at: now,
  })
}

/** @returns the updated entry, or `undefined` when the owner has none with this id. */
export async function updateServer(store: Store, owner: OwnerId, id: string, body: Record<string, unknown>, reserved: readonly string[]): Promise<McpServerRecord | undefined> {
  const existing = await store.mcpServers.get(owner, id)
  if (existing === undefined) return undefined
  const fields = parseFields(body, existing, reserved)
  if (fields.server_label !== undefined && await labelTaken(store, owner, fields.server_label, id)) throw new McpServerInputError(`You already have an MCP server named "${fields.server_label}"`, 409)
  // A changed address or sign-in makes the last test and tool list stale.
  const changed = fields.transport !== undefined && JSON.stringify(fields.transport) !== JSON.stringify(existing.transport)
  return await store.mcpServers.update(owner, id, {
    ...existing,
    ...fields,
    ...(changed ? { tools: null, last_test: null } : {}),
    updated_at: Math.floor(Date.now() / 1000),
  })
}

/** Agent rows (bots included) that use `id`. */
export async function agentsUsing(store: Store, owner: OwnerId, id: string): Promise<OAIAgent[]> {
  return (await allAgents(store, owner)).filter(agent => agent.mcp_servers?.includes(id) === true)
}

/** Drop `id` from the `mcp_servers` of every agent row that has it (the entry itself is untouched). */
export async function detachServer(store: Store, owner: OwnerId, id: string): Promise<OAIAgent[]> {
  const users = await agentsUsing(store, owner, id)
  for (const agent of users) {
    const rest = (agent.mcp_servers ?? []).filter(other => other !== id)
    const { mcp_servers: _old, ...without } = agent
    await store.agents.update(owner, agent.id, { ...without, ...(rest.length > 0 ? { mcp_servers: rest } : {}), updated_at: Math.floor(Date.now() / 1000) })
  }
  return users
}

/**
 * Connect to a transport with `{{vault.NAME}}` references resolved from the agent's granted secrets (or every secret of the
 * owner without an agent), list its tools and disconnect.
 * @param mayRunHere - whether this owner may start a program on this machine (a transport that is a command).
 */
export async function testTransport(vault: Vault, owner: OwnerId, agentId: string | undefined, transport: unknown, mayRunHere: boolean): Promise<McpTestResult> {
  if (!mayRunHere && isCommand(transport)) return { ok: false, error: { code: 'command_failed', message: COMMAND_REFUSED } }
  const granted = vault.enabled ? agentId === undefined ? await vault.all(owner) : await vault.granted(owner, agentId) : []
  const probe: OAIMcpTool = { type: 'mcp', server_label: 'test', transport: transport as OAIMcpTool['transport'] }
  const resolved = typeof probe.transport === 'object' && probe.transport !== null ? resolveTool(probe, new Map(granted.map(secret => [secret.name, secret.value]))) : { tool: probe }
  if ('missing' in resolved) return { ok: false, error: { code: 'invalid', message: missingMessage('test', resolved.missing).replace('MCP server test: ', '') } }
  const resolvedTransport = resolved.tool.transport
  const hidden = [...granted.map(secret => secret.value), ...Object.values((resolvedTransport.type === 'http' ? resolvedTransport.headers : resolvedTransport.env) ?? {})]
  return await testMcpServer(resolvedTransport, hidden)
}

/** Resolve vault refs and call one tool on a transport. */
export async function callTransport(vault: Vault, owner: OwnerId, agentId: string | undefined, transport: unknown, tool: string, args: Record<string, unknown>, mayRunHere: boolean, timeoutMs?: number): Promise<McpCallResult> {
  if (!mayRunHere && isCommand(transport)) return { ok: false, error: { code: 'command_failed', message: COMMAND_REFUSED } }
  const granted = vault.enabled ? agentId === undefined ? await vault.all(owner) : await vault.granted(owner, agentId) : []
  const probe: OAIMcpTool = { type: 'mcp', server_label: 'test', transport: transport as OAIMcpTool['transport'] }
  const resolved = typeof probe.transport === 'object' && probe.transport !== null ? resolveTool(probe, new Map(granted.map(secret => [secret.name, secret.value]))) : { tool: probe }
  if ('missing' in resolved) return { ok: false, error: { code: 'invalid', message: missingMessage('test', resolved.missing).replace('MCP server test: ', '') } }
  const resolvedTransport = resolved.tool.transport
  const hidden = [...granted.map(secret => secret.value), ...Object.values((resolvedTransport.type === 'http' ? resolvedTransport.headers : resolvedTransport.env) ?? {})]
  return await callMcpTool(resolvedTransport, tool, args, hidden, timeoutMs)
}

/** Call one tool on a registry server. */
export async function callServer(vault: Vault, owner: OwnerId, record: McpServerRecord, tool: string, args: Record<string, unknown>, mayRunHere: boolean, agentId?: string, timeoutMs?: number): Promise<McpCallResult> {
  return await callTransport(vault, owner, agentId, record.transport, tool, args, mayRunHere, timeoutMs)
}

/** The tools of a test result in the stored form. */
export function toolsOfTest(result: McpTestResult & { ok: true }): McpServerTool[] {
  return result.tools.map(tool => ({ name: tool.name, description: tool.description ?? null, tokens: tool.tokens, ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }) })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
}

/** Test a registry server and store what the test found on it. */
export async function testServer(store: Store, vault: Vault, owner: OwnerId, record: McpServerRecord, mayRunHere: boolean, agentId?: string): Promise<{ result: McpTestResult; record: McpServerRecord }> {
  const result = await testTransport(vault, owner, agentId, record.transport, mayRunHere)
  const at = Math.floor(Date.now() / 1000)
  const next: McpServerRecord = result.ok
    ? { ...record, tools: toolsOfTest(result), last_test: { ok: true, tools_count: result.tools.length, at }, updated_at: at }
    : { ...record, last_test: { ok: false, tools_count: 0, error: result.error, at }, updated_at: at }
  return { result, record: await store.mcpServers.update(owner, record.id, next) ?? next }
}

/**
 * Remember the tools a chat start saw on a registry server (when the list is complete: no `allowed_tools` cut it, and it
 * was not loaded on demand).
 * @param seen - the server's tools as the chat registered them (raw names).
 */
export async function recordMountedTools(store: Store, owner: OwnerId, record: McpServerRecord, seen: McpServerTool[]): Promise<void> {
  if (seen.length === 0 || record.allowed_tools !== null || loadsOnDemand(record)) return
  if (JSON.stringify(record.tools) === JSON.stringify(seen)) return
  const current = await store.mcpServers.get(owner, record.id)
  if (current === undefined) return
  await store.mcpServers.update(owner, record.id, { ...current, tools: seen })
}
