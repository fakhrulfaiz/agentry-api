/**
 * `/agents/vault/secrets` routes: list, create or change, delete an owner's Vault secrets. No answer ever carries a
 * value; errors name the problem, never the value.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import type { ApprovalBridge } from '../approvals/approval-bridge.ts'
import { json, readBody } from '../http.ts'
import { noteLoginGiven, noteSecretOutcome } from '../secrets/secret-outcomes.ts'
import { Bitwarden, BitwardenError } from '../secrets/bitwarden.ts'
import { Vault, VaultError, type VaultSecretInfo, type VaultSecretInput } from '../secrets/vault.ts'

function wire(secret: VaultSecretInfo): Record<string, unknown> {
  return { object: 'vault.secret', ...secret }
}

function fail(res: ServerResponse, error: unknown): void {
  if (error instanceof VaultError) {
    json(res, error.status, { error: { type: error.status === 501 ? 'server_error' : 'invalid_request_error', code: error.code, message: error.message } })
    return
  }
  if (error instanceof BitwardenError) {
    json(res, error.status, { error: { type: error.status === 501 ? 'server_error' : 'invalid_request_error', code: error.code, message: error.message } })
    return
  }
  throw error
}

/** Vault routes for the signed-in owner. */
export class VaultRoutes {
  constructor(private readonly vault: Vault, private readonly approvals?: ApprovalBridge, private readonly ownsSession?: (owner: OwnerId, sessionId: string) => Promise<boolean>) {}

  /**
   * Answer a pending `secret_request` login card: `{ name, username, password, site?, scope: 'vault' | 'chat' }`.
   * `vault` saves a login (granted to nobody new; approving grants the asking agent), `chat` keeps it for the asking
   * session only. The values go no further than the Vault; the approval answer carries none.
   */
  async answerRequest(req: IncomingMessage, res: ServerResponse, owner: OwnerId, actionId: string): Promise<void> {
    let body: Record<string, unknown>
    try {
      body = await readBody(req)
    } catch {
      json(res, 400, { error: { type: 'invalid_request_error', code: 'bad_request', message: 'body must be a JSON object' } })
      return
    }
    const found = this.approvals?.find(actionId)
    const tool = found?.action.tool_name
    // A `secret_request` login card or a `request_sign_in` card that offers a login (its `Login: NAME for HOST` line).
    const asked = found === undefined ? null
      : tool === 'secret_request' ? /^Wants a login named ([A-Z][A-Z0-9_]{0,63}) for (\S+?)(?: \(retry[^)]*\))?: /.exec(found.action.prompt)
      : tool === 'request_sign_in' ? /\nLogin: ([A-Z][A-Z0-9_]{0,63}) for (\S+?)(?: \(retry[^)]*\))?$/.exec(found.action.prompt)
      : null
    if (found === undefined || asked === null || !await (this.ownsSession?.(owner, found.sessionId) ?? Promise.resolve(false))) {
      json(res, 404, { error: { type: 'invalid_request_error', code: 'not_found', message: 'no such pending login request' } })
      return
    }
    const name = asked[1]!
    const scope = body['scope']
    if (scope !== 'vault' && scope !== 'chat') {
      json(res, 400, { error: { type: 'invalid_request_error', code: 'invalid_value', message: 'scope must be "vault" or "chat"' } })
      return
    }
    try {
      // The asked-for site is fixed by the request; the card cannot change it.
      const login = { site: asked[2]!, username: body['username'], password: body['password'] }
      if (scope === 'chat') {
        this.vault.setTemp(owner, found.source, name, login)
      } else {
        const exists = (await this.vault.list(owner)).some(secret => secret.name === name && secret.kind === 'login')
        await this.vault.put(owner, name, { kind: 'login', site: login.site, username: login.username as string, password: login.password as string, ...(exists ? {} : { agents: [] }) })
        this.vault.dropTemp(found.source, name)
      }
      if (tool === 'request_sign_in') {
        noteLoginGiven(found!.source, name, scope)
        noteSecretOutcome(actionId, scope === 'chat' ? 'Login for this chat' : 'Login saved')
      } else {
        noteSecretOutcome(actionId, scope === 'chat' ? 'For this chat' : 'Saved to Vault')
      }
      json(res, 200, { object: 'vault.request.answered', name, scope })
    } catch (error) {
      fail(res, error)
    }
  }

  async list(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { object: 'list', enabled: this.vault.enabled, data: (await this.vault.list(owner)).map(wire) })
  }

  async put(req: IncomingMessage, res: ServerResponse, owner: OwnerId, name: string): Promise<void> {
    let body: Record<string, unknown>
    try {
      body = await readBody(req)
    } catch {
      json(res, 400, { error: { type: 'invalid_request_error', code: 'bad_request', message: 'body must be a JSON object' } })
      return
    }
    const input: VaultSecretInput = {}
    if ('kind' in body) input.kind = body['kind'] as 'value' | 'login'
    if ('value' in body) input.value = body['value'] as string
    if ('site' in body) input.site = body['site'] as string
    if ('username' in body) input.username = body['username'] as string
    if ('password' in body) input.password = body['password'] as string
    if ('note' in body) input.note = body['note'] as string | null
    if ('agents' in body) input.agents = body['agents'] as 'all' | string[]
    if ('source' in body) input.source = body['source'] as VaultSecretInput['source']
    try {
      json(res, 200, wire(await this.vault.put(owner, name, input)))
    } catch (error) {
      fail(res, error)
    }
  }

  async remove(res: ServerResponse, owner: OwnerId, name: string): Promise<void> {
    try {
      if (!await this.vault.remove(owner, name)) {
        json(res, 404, { error: { type: 'invalid_request_error', code: 'not_found', message: `no secret named ${name}` } })
        return
      }
      json(res, 200, { object: 'vault.secret.deleted', name, deleted: true })
    } catch (error) {
      fail(res, error)
    }
  }
}

/** `/agents/vault/sources` routes: the password managers the Vault reads from (Bitwarden or Vaultwarden). */
export class VaultSourceRoutes {
  constructor(private readonly bitwarden: Bitwarden) {}

  async list(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { object: 'list', data: [await this.bitwarden.status(owner)] })
  }

  async connect(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    let body: Record<string, unknown>
    try {
      body = await readBody(req)
    } catch {
      json(res, 400, { error: { type: 'invalid_request_error', code: 'bad_request', message: 'body must be a JSON object' } })
      return
    }
    try {
      json(res, 200, await this.bitwarden.connect(owner, {
        server_url: body['server_url'] as string,
        client_id: body['client_id'] as string,
        client_secret: body['client_secret'] as string,
        master_password: body['master_password'] as string,
      }))
    } catch (error) {
      fail(res, error)
    }
  }

  async refresh(res: ServerResponse, owner: OwnerId): Promise<void> {
    try {
      json(res, 200, await this.bitwarden.refresh(owner))
    } catch (error) {
      fail(res, error)
    }
  }

  async disconnect(res: ServerResponse, owner: OwnerId): Promise<void> {
    try {
      await this.bitwarden.disconnect(owner)
      json(res, 200, { object: 'vault.source.deleted', kind: 'bitwarden', deleted: true })
    } catch (error) {
      fail(res, error)
    }
  }

  async items(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    try {
      json(res, 200, { object: 'list', data: await this.bitwarden.items(owner, url.searchParams.get('q') ?? undefined) })
    } catch (error) {
      fail(res, error)
    }
  }
}
