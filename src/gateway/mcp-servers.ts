/**
 * The owner's MCP server registry (`mcp-servers.ts`):
 *
 * - `GET/POST /agents/mcp_servers`, `GET/POST/DELETE /agents/mcp_servers/{id}`
 * - `POST /agents/mcp_servers/{id}/test`: connect, list the tools, store the result on the entry.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { McpServerInputError, agentsUsing, allAgents, callServer, createServer, detachServer, listServers, serverWire, testServer, updateServer, usersOf } from '../mcp-servers.ts'
import type { McpServerRecord } from '../types.ts'
import type { GatewayHost } from './host.ts'

/** Registry MCP server routes. */
export class McpServerRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'mayRunHere' | 'store' | 'vault' | 'composio' | 'delegatePresets'>) {}

  private reserved(): string[] {
    return [this.host.composio.serverLabel.toLowerCase()]
  }

  /** A rejected body answers 400, or 409 when the label is taken. */
  private reject(res: ServerResponse, error: unknown): void {
    if (!(error instanceof McpServerInputError)) throw error
    if (error.status === 409) writeRequestError(res, new AgentsApiRequestError(error.message, 409, 'mcp_server_label_taken'))
    else badRequest(res, error.message)
  }

  /** The entry as sent, with who uses it. */
  private async wire(owner: OwnerId, record: McpServerRecord): Promise<ReturnType<typeof serverWire>> {
    return serverWire(record, usersOf(await agentsUsing(this.host.store, owner, record.id)).get(record.id) ?? [])
  }

  /** Live setups of agents that use a server are rebuilt from the registry at their next start. */
  private async evict(agents: readonly { id: string }[]): Promise<void> {
    for (const agent of agents) await this.host.delegatePresets?.evictAgent(agent.id)
  }

  /** `GET /agents/mcp_servers`. */
  async list(res: ServerResponse, owner: OwnerId): Promise<void> {
    const users = usersOf(await allAgents(this.host.store, owner))
    const data = (await listServers(this.host.store, owner)).map(record => serverWire(record, users.get(record.id) ?? []))
    json(res, 200, { object: 'list', data })
  }

  /** `POST /agents/mcp_servers`. */
  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    try {
      json(res, 200, serverWire(await createServer(this.host.store, owner, await readBody(req), this.reserved()), []))
    } catch (error) {
      this.reject(res, error)
    }
  }

  /** `GET /agents/mcp_servers/{server_id}`. */
  async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'server_id')
    const record = await this.host.store.mcpServers.get(owner, id)
    if (record === undefined) {
      notFound(res, `MCP server "${id}" not found`)
      return
    }
    json(res, 200, await this.wire(owner, record))
  }

  /** `POST /agents/mcp_servers/{server_id}`. */
  async update(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'server_id')
    let record
    try {
      record = await updateServer(this.host.store, owner, id, await readBody(req), this.reserved())
    } catch (error) {
      this.reject(res, error)
      return
    }
    if (record === undefined) {
      notFound(res, `MCP server "${id}" not found`)
      return
    }
    const users = await agentsUsing(this.host.store, owner, id)
    await this.evict(users)
    json(res, 200, serverWire(record, usersOf(users).get(id) ?? []))
  }

  /** `DELETE /agents/mcp_servers/{server_id}`: also removes it from every agent and bot that used it. */
  async remove(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'server_id')
    if (await this.host.store.mcpServers.get(owner, id) === undefined) {
      notFound(res, `MCP server "${id}" not found`)
      return
    }
    const detached = await detachServer(this.host.store, owner, id)
    await this.host.store.mcpServers.delete(owner, id)
    await this.evict(detached)
    json(res, 200, { id, object: 'agent.mcp_server.deleted', deleted: true, detached_from: usersOf(detached).get(id) ?? [] })
  }

  /** `POST /agents/mcp_servers/{server_id}/test`: the test result plus the stored entry (`server`). */
  async test(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'server_id')
    const record = await this.host.store.mcpServers.get(owner, id)
    if (record === undefined) {
      notFound(res, `MCP server "${id}" not found`)
      return
    }
    const body = await readBody(req)
    const agentId = body['agent_id']
    if (agentId !== undefined && agentId !== null && typeof agentId !== 'string') {
      badRequest(res, 'agent_id must be a string')
      return
    }
    if (typeof agentId === 'string' && await this.host.store.agents.get(owner, agentId) === undefined) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    const done = await testServer(this.host.store, this.host.vault, owner, record, this.host.mayRunHere(owner), typeof agentId === 'string' ? agentId : undefined)
    json(res, 200, { ...done.result, server: await this.wire(owner, done.record) })
  }

  /** `POST /agents/mcp_servers/{server_id}/call`: call one tool (dynamic MCP inspector). */
  async call(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'server_id')
    const record = await this.host.store.mcpServers.get(owner, id)
    if (record === undefined) {
      notFound(res, `MCP server "${id}" not found`)
      return
    }
    const body = await readBody(req)
    const tool = body['tool']
    if (typeof tool !== 'string' || tool.trim() === '') {
      badRequest(res, 'tool is required')
      return
    }
    const args = body['arguments']
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      badRequest(res, 'arguments must be an object')
      return
    }
    const agentId = body['agent_id']
    if (agentId !== undefined && agentId !== null && typeof agentId !== 'string') {
      badRequest(res, 'agent_id must be a string')
      return
    }
    if (typeof agentId === 'string' && await this.host.store.agents.get(owner, agentId) === undefined) {
      notFound(res, `Agent "${agentId}" not found`)
      return
    }
    const result = await callServer(this.host.vault, owner, record, tool, (args ?? {}) as Record<string, unknown>, this.host.mayRunHere(owner), typeof agentId === 'string' ? agentId : undefined)
    json(res, 200, result)
  }
}
