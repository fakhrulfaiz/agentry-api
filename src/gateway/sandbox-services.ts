/** `GET/POST /agents/sandbox-services`, `POST/DELETE /agents/sandbox-services/{id}`, `.../test`, `.../{id}/check`, `POST /agents/sandbox-default`. */
import type { ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { json, readBody, routeParam, writeRequestError } from '../http.ts'
import { SandboxServiceError, type SandboxServices } from '../sandbox/services.ts'
import type { Route } from './types.ts'

export function sandboxServiceRoutes(options: { services: SandboxServices | undefined; isAdmin: (owner: OwnerId) => boolean; here: () => boolean }): Route[] {
  const { services, isAdmin } = options

  const list = async (res: ServerResponse, owner: OwnerId, status = 200): Promise<void> => {
    const admin = isAdmin(owner)
    const held = admin && services !== undefined ? await services.counts() : undefined
    const main = services?.defaultId() ?? null
    json(res, status, {
      object: 'list',
      /** What this machine is to the person: their own computer, or the server. */
      here: options.here() ? 'computer' : 'server',
      default_id: main,
      can_manage: admin && services !== undefined,
      data: await Promise.all((services?.list() ?? []).map(async (service) => {
        const answer = await services!.check(service.id)
        return {
          id: service.id,
          object: 'agent.sandbox_service',
          name: service.name,
          managed: service.managed,
          is_default: service.id === main,
          state: !answer.ok ? 'down' : answer.chat_helper === 'missing' ? 'no_chat_helper' : 'ready',
          ...(answer.ok ? {} : { code: answer.code, message: answer.message }),
          // Where it is and how full it is are the admin's to know.
          ...(admin ? { address: service.address, sandboxes: held?.get(service.id) ?? 0 } : {}),
        }
      })),
    })
  }

  /** Runs an admin's change and answers the list; a problem they can put right is a sentence. */
  const change = async (res: ServerResponse, owner: OwnerId, work: (services: SandboxServices) => Promise<unknown>): Promise<void> => {
    if (!isAdmin(owner)) return json(res, 403, { error: { type: 'permission_error', code: 'admin_only', message: 'Only an admin can change sandbox services' } })
    try {
      if (services === undefined) throw new AgentsApiRequestError('Sandbox services are not available here', 501, 'sandbox_services_unavailable')
      await work(services)
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) return writeRequestError(res, error)
      if (!(error instanceof SandboxServiceError)) throw error
      const status = error.code === 'not_found' ? 404 : error.code === 'secrets_off' ? 501 : 400
      return writeRequestError(res, new AgentsApiRequestError(error.message, status, `sandbox_service_${error.code.replaceAll('-', '_')}`))
    }
    await list(res, owner)
  }

  const root = '/agents/sandbox-services'
  const one = `${root}/:service_id`
  return [
    { method: 'GET', pattern: root, handler: (_req, res, _url, _params, p) => list(res, p.owner) },
    { method: 'POST', pattern: root, handler: async (req, res, _url, _params, p) => {
      const { name, address, key, holds_old } = await readBody(req)
      await change(res, p.owner, services => services.add({ name, address, key, holds_old: holds_old === true }, p.owner))
    } },
    // Before `{id}`, or “test” would read as an id.
    { method: 'POST', pattern: `${root}/test`, handler: async (req, res, _url, _params, p) => {
      if (!isAdmin(p.owner) || services === undefined) return change(res, p.owner, async () => undefined)
      const { address, key } = await readBody(req)
      json(res, 200, { object: 'agent.sandbox_service.test', ...await services.test({ address, key }) })
    } },
    { method: 'POST', pattern: `${one}/check`, handler: async (_req, res, _url, params, p) => {
      await services?.check(routeParam(params, 'service_id'), true)
      await list(res, p.owner)
    } },
    { method: 'POST', pattern: one, handler: async (req, res, _url, params, p) => {
      const { name, address, key } = await readBody(req)
      await change(res, p.owner, services => services.update(routeParam(params, 'service_id'), { name, address, key }))
    } },
    { method: 'DELETE', pattern: one, handler: (_req, res, _url, params, p) => change(res, p.owner, services => services.remove(routeParam(params, 'service_id'))) },
    { method: 'POST', pattern: '/agents/sandbox-default', handler: async (req, res, _url, _params, p) => {
      const { service_id: id } = await readBody(req)
      await change(res, p.owner, async (services) => {
        if (id !== null && typeof id !== 'string') throw new AgentsApiRequestError('Field "service_id" must be a sandbox service id, or null for this machine', 400, 'bad_request')
        await services.setDefault(id)
      })
    } },
  ]
}
