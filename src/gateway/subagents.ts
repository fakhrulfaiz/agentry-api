/**
 * Subagent resources, turns and items.
 *
 * Moved out of `gateway.ts` unchanged; `host` is the gateway's closures (`GatewayHost`).
 */

import type { ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import { json, notFound, routeParam } from '../http.ts'
import { subagentResource } from '../session-registry.ts'
import { baseOf } from '../session-resource.ts'
import { runItems, runResource, runTurn } from '../claude-code/runs.ts'
import type { LoggedSubagent } from '../history/session-history.ts'
import { type SessionIndexRow } from '../store/store.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'

/** Subagent resources, turns and items. */
export class SubagentRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'history' | 'requireSession' | 'sessionRegistry' | 'store'>) {}

  /**
   * Subagents of a session: children seen live by this process come from the
   * registry (the cache), the rest are rebuilt from their Session logs through
   * the same projection. A child belongs to its parent's owner, so callers
   * check the parent first.
   * @param row - the parent's index row.
   * @param childId - only this child, when given.
   * @returns the children, oldest first.
   */
  async subagentsOf(row: SessionIndexRow, childId?: string): Promise<LoggedSubagent[]> {
    const live = new Map(this.host.sessionRegistry.listSubagents(row.id)
      .filter(child => childId === undefined || child.id === childId)
      .map(child => [child.id, { resource: subagentResource(child), turns: child.turns, items: child.items }]))
    if (childId !== undefined && live.has(childId)) return [live.get(childId)!]
    const logged = await this.host.history.subagents(row.id, baseOf(row).agent.id, childId)
    const merged = logged.map(child => live.get(child.resource.id) ?? child)
    for (const [id, child] of live) {
      if (!merged.some(row => row.resource.id === id)) merged.push(child)
    }
    // External helpers (Claude Code) have no child Session; each run is kept as a row.
    for (const run of await this.host.store.externalRuns.list(row.ownerId, row.id)) {
      if (childId !== undefined && run.id !== childId) continue
      merged.push({ resource: runResource(run), turns: [runTurn(run, baseOf(row).agent.id)], items: runItems(run) })
    }
    return merged.sort((a, b) => a.resource.created_at - b.resource.created_at)
  }

  async listSubagents(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const row = await this.host.requireSession(res, owner, routeParam(params, 'session_id'))
    if (!row) return
    json(res, 200, { object: 'list', data: (await this.subagentsOf(row)).map(child => child.resource) })
  }

  async getSubagent(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const child = await this.requireSubagent(res, params, owner)
    if (!child) return
    json(res, 200, child.resource)
  }

  async listSubagentTurns(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const child = await this.requireSubagent(res, params, owner)
    if (!child) return
    json(res, 200, { object: 'list', data: child.turns })
  }

  async getSubagentTurn(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const child = await this.requireSubagent(res, params, owner)
    if (!child) return
    const turn = child.turns.find(row => row.id === routeParam(params, 'turn_id'))
    if (!turn) {
      notFound(res, 'turn not found')
      return
    }
    json(res, 200, turn)
  }

  async listSubagentItems(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const child = await this.requireSubagent(res, params, owner)
    if (!child) return
    json(res, 200, { object: 'list', data: child.items })
  }

  async listSubagentTurnItems(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const child = await this.requireSubagent(res, params, owner)
    if (!child) return
    const turnId = routeParam(params, 'turn_id')
    if (!child.turns.some(row => row.id === turnId)) {
      notFound(res, 'turn not found')
      return
    }
    json(res, 200, { object: 'list', data: child.items.filter(item => item.turn_id === turnId) })
  }

  async requireSubagent(
    res: ServerResponse,
    params: Record<string, string>,
    owner: OwnerId,
  ): Promise<LoggedSubagent | undefined> {
    const row = await this.host.requireSession(res, owner, routeParam(params, 'session_id'))
    if (!row) return undefined
    const child = (await this.subagentsOf(row, routeParam(params, 'subagent_id')))[0]
    if (!child) notFound(res, 'subagent not found')
    return child
  }
}
