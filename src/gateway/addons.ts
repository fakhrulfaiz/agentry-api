/** `GET/POST /agents/addons`, `GET/POST/DELETE /agents/addons/{id}`, `POST /agents/addons/{id}/check`. */
import type { ServerResponse } from 'node:http'
import { Addons, addonWire } from '../addons/addons.ts'
import { AddonError } from '../addons/client.ts'
import type { AddonRecord } from '../addons/types.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { json, notFound, readBody, routeParam, writeRequestError } from '../http.ts'
import { McpServerInputError } from '../mcp-servers.ts'
import type { Route } from './types.ts'

export function addonRoutes(addons: Addons): Route[] {
  /** Answers the add-on; a problem the owner can fix is a 400 with its sentence. */
  const answer = async (res: ServerResponse, id: string, work: () => Promise<AddonRecord | undefined>): Promise<void> => {
    try {
      const record = await work()
      if (record === undefined) notFound(res, `Add-on "${id}" not found`)
      else json(res, 200, addonWire(record))
    } catch (error: unknown) {
      if (!(error instanceof AddonError || error instanceof McpServerInputError)) throw error
      writeRequestError(res, new AgentsApiRequestError(error.message, 400, 'addon_unavailable'))
    }
  }
  const one = '/agents/addons/:addon_id'
  return [
    { method: 'GET', pattern: '/agents/addons', handler: async (_req, res, _url, _params, p) => { json(res, 200, { object: 'list', data: (await addons.fresh(p.owner)).map(addonWire) }) } },
    { method: 'POST', pattern: '/agents/addons', handler: async (req, res, _url, _params, p) => { const { address, key } = await readBody(req); await answer(res, '', () => addons.add(p.owner, { address, key })) } },
    { method: 'POST', pattern: `${one}/check`, handler: (_req, res, _url, params, p) => { const id = routeParam(params, 'addon_id'); return answer(res, id, () => addons.check(p.owner, id)) } },
    { method: 'POST', pattern: one, handler: async (req, res, _url, params, p) => { const id = routeParam(params, 'addon_id'); const { enabled, address, key } = await readBody(req); await answer(res, id, () => addons.update(p.owner, id, { enabled, address, key })) } },
    { method: 'DELETE', pattern: one, handler: async (_req, res, _url, params, p) => {
      const id = routeParam(params, 'addon_id')
      if (await addons.remove(p.owner, id)) json(res, 200, { id, object: 'agent.addon.deleted', deleted: true })
      else notFound(res, `Add-on "${id}" not found`)
    } },
  ]
}
