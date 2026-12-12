/**
 * Saved app tools (`/agents/app-tools`): list and delete the owner's wrapper tools made by the Agentry assistant.
 */

import type { ServerResponse } from 'node:http'
import { json, notFound, routeParam } from '../http.ts'
import type { OwnerId } from '../auth/authenticator.ts'
import type { GatewayHost } from './host.ts'

/** Owner-scoped list and delete of saved app tools. */
export class AppToolRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'store'>) {}

  async listAppTools(res: ServerResponse, owner: OwnerId): Promise<void> {
    const page = await this.host.store.appTools.list(owner, { limit: 100 })
    json(res, 200, {
      object: 'list',
      data: page.data.map(r => ({
        id: r.id,
        name: r.name,
        app: r.app,
        slug: r.slug,
        description: r.description,
        inputs: Object.keys(r.spec.inputs),
        write: r.write,
        created_at: r.created_at,
      })),
    })
  }

  async deleteAppTool(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'app_tool_id')
    if (!(await this.host.store.appTools.delete(owner, id))) {
      notFound(res, `App tool "${id}" not found`)
      return
    }
    json(res, 200, { id, object: 'app_tool.deleted', deleted: true })
  }
}
