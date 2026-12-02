/**
 * Owner-scoped HTTP routes for bot departments.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { BotDepartmentInputError, createDepartment, deleteDepartment, listDepartments, renameDepartment } from '../bot-departments.ts'
import { badRequest, json, notFound, readBody, routeParam } from '../http.ts'
import type { BotDepartment } from '../types.ts'
import type { GatewayHost } from './host.ts'

function wire(department: BotDepartment): Omit<BotDepartment, 'owner_id'> {
  const out: Record<string, unknown> = { ...department }
  delete out.owner_id
  return out as Omit<BotDepartment, 'owner_id'>
}

function rejectInput(res: ServerResponse, error: unknown): void {
  if (!(error instanceof BotDepartmentInputError)) throw error
  badRequest(res, error.message)
}

/** Department CRUD. */
export class BotDepartmentRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'store'>) {}

  async list(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { object: 'list', data: (await listDepartments(this.host.store, owner)).map(wire) })
  }

  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    try {
      const body = await readBody(req)
      json(res, 200, wire(await createDepartment(this.host.store, owner, body.name)))
    } catch (error) { rejectInput(res, error) }
  }

  async rename(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'department_id')
    try {
      const body = await readBody(req)
      const department = await renameDepartment(this.host.store, owner, id, body.name)
      if (department === undefined) { notFound(res, `Department "${id}" not found`); return }
      json(res, 200, wire(department))
    } catch (error) { rejectInput(res, error) }
  }

  async delete(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'department_id')
    const result = await deleteDepartment(this.host.store, owner, id)
    if (result === undefined) { notFound(res, `Department "${id}" not found`); return }
    json(res, 200, { id, object: 'bot_department.deleted', deleted: true, moved: result.moved })
  }
}
