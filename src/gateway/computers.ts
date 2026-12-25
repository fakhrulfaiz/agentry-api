/** `GET /agents/computers`, `POST /agents/computers/codes`, `POST /agents/computers/{id}/stop`, `DELETE /agents/computers/{id}`: the person's own computers. */
import type { OwnerId } from '../auth/authenticator.ts'
import type { ServerResponse } from 'node:http'
import { SandboxApiError } from '@agentry/sandbox/client'
import type { Computers } from '../computers/computers.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { badRequest, json, readBody, routeParam, writeRequestError } from '../http.ts'
import type { Route } from './types.ts'

export function computerRoutes(options: { computers: Computers; services: (owner: OwnerId) => number }): Route[] {
  const { computers } = options
  const answer = async (res: ServerResponse, work: () => Promise<void>): Promise<void> => {
    try {
      await work()
    } catch (error: unknown) {
      if (!(error instanceof SandboxApiError)) throw error
      // A full list or a used code is the person's to know; anything else is the service's trouble.
      const status = error.status === 404 || error.status === 409 || error.status === 429 ? error.status : 503
      writeRequestError(res, new AgentsApiRequestError(error.message, status, `computer_${error.code}`))
    }
  }
  const root = '/agents/computers'
  return [
    { method: 'GET', pattern: root, handler: async (_req, res, _url, _params, p) => {
      const { data, away } = await computers.list(p.owner)
      json(res, 200, { object: 'list', can_connect: options.services(p.owner) > 0, away, data: data.map(computer => ({ ...computer, object: 'agent.computer' })) })
    } },
    { method: 'POST', pattern: `${root}/codes`, handler: async (req, res, _url, _params, p) => {
      const { service_id: serviceId } = await readBody(req)
      if (serviceId !== undefined && typeof serviceId !== 'string') return badRequest(res, 'service_id must be a string')
      await answer(res, async () => { json(res, 201, { object: 'agent.computer.code', ...await computers.newCode(p.owner, serviceId) }) })
    } },
    { method: 'POST', pattern: `${root}/:computer_id/stop`, handler: (_req, res, _url, params, p) => answer(res, async () => {
      const id = routeParam(params, 'computer_id')
      await computers.stop(p.owner, id)
      json(res, 200, { id, object: 'agent.computer', stopped: true })
    }) },
    { method: 'DELETE', pattern: `${root}/:computer_id`, handler: (_req, res, _url, params, p) => answer(res, async () => {
      const id = routeParam(params, 'computer_id')
      await computers.remove(p.owner, id)
      json(res, 200, { id, object: 'agent.computer', deleted: true })
    }) },
  ]
}
