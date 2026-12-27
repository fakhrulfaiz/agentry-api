/**
 * The model for side jobs, those nobody waits for: a chat's title and learning. Server-wide, kept where DSH keeps it (the
 * `auxiliary-model` row). Nothing chosen: each chat's own model, so no chat's text goes to a provider that nobody picked.
 *
 * - `GET /agents/side-model`: `{ model, provider, can_configure }`; `model` is null when nothing is chosen.
 * - `POST /agents/side-model` `{ model }` (admin): a chat model of this server, or null.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Principal } from '../auth/authenticator.ts'
import type { Route } from '../gateway.ts'
import { json, readBody } from '../http.ts'

const ROW = 'auxiliary-model'

export interface SideModelSettings {
  describe: () => Array<{ ns: string; value: unknown }>
  update: (ns: string, patch: Record<string, unknown>) => Promise<unknown>
}

interface SideModelDeps {
  settings: () => SideModelSettings | undefined
  /** The provider that has this chat model; undefined when none has it, or it may not be used for this. */
  providerOf: (model: string) => Promise<string | undefined>
}

const fail = (res: ServerResponse, status: number, code: string, message: string): void => {
  json(res, status, { error: { type: status === 403 ? 'permission_error' : status >= 500 ? 'server_error' : 'invalid_request_error', message, code } })
}

export class SideModelApi {
  constructor(private readonly deps: SideModelDeps) {}

  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/side-model', handler: (_req, res, _url, _params, principal) => Promise.resolve(this.answer(res, principal)) },
      { method: 'POST', pattern: '/agents/side-model', handler: (req, res, _url, _params, principal) => this.save(req, res, principal) },
    ]
  }

  /** Nobody can use a removed provider: side jobs go back to each chat's own model. */
  async providerRemoved(provider: string): Promise<void> {
    if (this.chosen()?.provider === provider) await this.write(null)
  }

  private chosen(): { provider: string; model: string } | undefined {
    const value = this.deps.settings()?.describe().find(row => row.ns === ROW)?.value as { model?: unknown } | undefined
    const model = value?.model as { provider?: unknown; model?: unknown } | string | undefined
    return typeof model === 'object' && typeof model.provider === 'string' && typeof model.model === 'string' ? { provider: model.provider, model: model.model } : undefined
  }

  private async write(route: { provider: string; model: string } | null): Promise<void> {
    // "automatic" is the chat's own model here: our profile empties DSH's list of candidates.
    await this.deps.settings()?.update(ROW, { model: route ?? 'automatic' })
  }

  private answer(res: ServerResponse, principal: Principal): void {
    const chosen = this.chosen()
    json(res, 200, { object: 'side_model', model: chosen?.model ?? null, provider: chosen?.provider ?? null, can_configure: principal.roles.has('agentry-admin') && this.isThere() })
  }

  private isThere(): boolean {
    return this.deps.settings()?.describe().some(row => row.ns === ROW) === true
  }

  private async save(req: IncomingMessage, res: ServerResponse, principal: Principal): Promise<void> {
    if (!principal.roles.has('agentry-admin')) return fail(res, 403, 'admin_required', 'An Agentry admin role is required to choose the model for side jobs.')
    if (!this.isThere()) return fail(res, 501, 'side_model_unavailable', 'This server cannot choose a model for side jobs.')
    const { model } = await readBody(req) as { model?: unknown }
    if (model !== null && (typeof model !== 'string' || model === '')) return fail(res, 400, 'bad_request', 'Field "model" must be a model id or null')
    const provider = model === null ? undefined : await this.deps.providerOf(model)
    if (model !== null && provider === undefined) return fail(res, 400, 'unknown_model', `No provider of this server has the chat model ${model}.`)
    try {
      await this.write(model === null ? null : { provider: provider!, model })
    } catch (error: unknown) {
      return fail(res, 400, 'side_model_rejected', error instanceof Error ? error.message : String(error))
    }
    this.answer(res, principal)
  }
}
