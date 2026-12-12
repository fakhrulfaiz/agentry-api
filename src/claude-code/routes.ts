/**
 * Claude Code sign-in and status (Agentry extension, owner scoped):
 *
 * - `GET /agents/connectors/claude-code`: `{ object, enabled, secrets_enabled, configured, updated_at, delegate_id }`; never the token.
 * - `POST /agents/connectors/claude-code/sign-in`: start; answers `{ id, url }`, the Anthropic page to open.
 * - `POST /agents/connectors/claude-code/sign-in/complete` `{ id, code }`: finish with the code the page showed; the token is sealed.
 * - `DELETE /agents/connectors/claude-code/sign-in/{id}`: cancel a started sign-in.
 * - `DELETE /agents/connectors/claude-code`: sign out (deletes the stored token).
 *
 * Without Claude Code in `AGENTRY_CODING_TOOLS` (or `AGENTRY_CLAUDE_CODE=1`) the sign-in routes answer 404 `claude_code_disabled`; without `secrets.key` 501 `secrets_disabled`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import type { Route } from '../gateway.ts'
import { json, readBody, routeParam } from '../http.ts'
import type { OwnerSecrets, SecretStatus } from '../secrets/owner-secrets.ts'
import { CLAUDE_CODE_DELEGATE_ID, CLAUDE_CODE_SECRET } from '../coding/host.ts'
import { SignInError, type ClaudeSignIn } from './signin.ts'

/** Dependencies of {@link ClaudeCodeApi}. */
export interface ClaudeCodeApiDeps {
  /** Whether the deployment offers Claude Code (`AGENTRY_CODING_TOOLS` / `AGENTRY_CLAUDE_CODE=1`). */
  enabled: boolean
  secrets: OwnerSecrets
  signIn: ClaudeSignIn
}

function fail(res: ServerResponse, status: number, code: string, message: string): void {
  json(res, status, { error: { type: status >= 500 ? 'server_error' : 'invalid_request_error', message, code } })
}

/** What may be shown about the stored token: whether it exists and since when. */
const body = (enabled: boolean, secretsEnabled: boolean, status: SecretStatus) => ({
  object: 'connector.claude_code',
  enabled,
  secrets_enabled: secretsEnabled,
  configured: status.configured,
  updated_at: status.updated_at,
  delegate_id: CLAUDE_CODE_DELEGATE_ID,
})

/** Routes of the owner's Claude Code sign-in. */
export class ClaudeCodeApi {
  constructor(private readonly deps: ClaudeCodeApiDeps) {}

  routes(): Route[] {
    return [
      { method: 'GET', pattern: '/agents/connectors/claude-code', handler: (_req, res, _url, _params, p) => this.status(res, p.owner) },
      { method: 'DELETE', pattern: '/agents/connectors/claude-code', handler: (_req, res, _url, _params, p) => this.signOut(res, p.owner) },
      { method: 'POST', pattern: '/agents/connectors/claude-code/sign-in', handler: (_req, res, _url, _params, p) => this.start(res, p.owner) },
      { method: 'POST', pattern: '/agents/connectors/claude-code/sign-in/complete', handler: (req, res, _url, _params, p) => this.complete(req, res, p.owner) },
      { method: 'DELETE', pattern: '/agents/connectors/claude-code/sign-in/:sign_in_id', handler: (_req, res, _url, params, p) => this.cancel(res, routeParam(params, 'sign_in_id'), p.owner) },
    ]
  }

  private blocked(res: ServerResponse): boolean {
    if (!this.deps.enabled) {
      fail(res, 404, 'claude_code_disabled', 'Claude Code is not turned on for this server.')
      return true
    }
    if (!this.deps.secrets.enabled) {
      fail(res, 501, 'secrets_disabled', 'This server cannot store sign-in tokens. Ask the administrator to set AGENTRY_SECRETS_KEY.')
      return true
    }
    return false
  }

  private async status(res: ServerResponse, owner: OwnerId): Promise<void> {
    const { enabled, secrets } = this.deps
    json(res, 200, body(enabled, secrets.enabled, enabled ? await secrets.status(owner, CLAUDE_CODE_SECRET) : { configured: false, last4: null, updated_at: null }))
  }

  private async start(res: ServerResponse, owner: OwnerId): Promise<void> {
    if (this.blocked(res)) return
    try {
      const started = await this.deps.signIn.start(owner)
      json(res, 200, { object: 'connector.claude_code.sign_in', ...started })
    } catch (error: unknown) {
      this.signInFailure(res, error)
    }
  }

  private async complete(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    if (this.blocked(res)) return
    const input = await readBody(req)
    try {
      const token = await this.deps.signIn.complete(owner, String(input['id'] ?? ''), String(input['code'] ?? ''))
      json(res, 200, body(true, true, await this.deps.secrets.set(owner, CLAUDE_CODE_SECRET, token)))
    } catch (error: unknown) {
      this.signInFailure(res, error)
    }
  }

  private async cancel(res: ServerResponse, id: string, owner: OwnerId): Promise<void> {
    await this.deps.signIn.cancel(owner, id)
    json(res, 200, { object: 'connector.claude_code.sign_in', id, cancelled: true })
  }

  private async signOut(res: ServerResponse, owner: OwnerId): Promise<void> {
    if (this.blocked(res)) return
    json(res, 200, body(true, true, await this.deps.secrets.remove(owner, CLAUDE_CODE_SECRET)))
  }

  private signInFailure(res: ServerResponse, error: unknown): void {
    if (!(error instanceof SignInError)) throw error
    const status = error.code === 'bad_code' || error.code === 'rejected' ? 400 : error.code === 'unknown_flow' ? 409 : 502
    fail(res, status, `claude_sign_in_${error.code}`, error.message)
  }
}
