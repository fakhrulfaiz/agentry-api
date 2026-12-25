/** `GET`/`POST /agents/screen`: whether a bot is using this computer's screen, and the tray's Stop for all screen use. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { badRequest, json, notFound, readBody } from '../http.ts'
import { screenActivity, type ScreenActivity } from '../screen/computer-use.ts'
import { ownDisplay, type OwnDisplay } from '../screen/own-display.ts'
import type { OpsSettingsStore } from '../ops/store.ts'

const OWN_DISPLAY = 'own-display'

export class ScreenRoutes {
  constructor(
    private readonly ctx: Context,
    private readonly activity: ScreenActivity = screenActivity,
    private readonly settings?: () => OpsSettingsStore,
    private readonly display: OwnDisplay = ownDisplay,
  ) {}

  /** Reads the saved switch, once the store is open. */
  async load(): Promise<void> {
    this.display.turn((await this.settings?.().get(OWN_DISPLAY))?.body['on'] === true)
  }

  /** `GET /agents/screen/own-display`. */
  async ownDisplay(res: ServerResponse): Promise<void> {
    json(res, 200, { on: this.display.enabled, available: await this.display.available() })
  }

  /** `POST /agents/screen/own-display`: whether windows that bots open go to a display of their own. */
  async setOwnDisplay(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { on } = await readBody(req)
    if (typeof on !== 'boolean') return badRequest(res, 'on must be a boolean')
    await this.settings?.().put(OWN_DISPLAY, { body: { on }, sealed: null })
    this.display.turn(on)
    await this.ownDisplay(res)
  }

  private state(): Record<string, unknown> {
    return { object: 'agent.screen', available: this.activity.available(this.ctx), busy: this.activity.busy(), stopped: this.activity.stopped, session_id: this.activity.sessionId(), activity: this.activity.steps() }
  }

  show(res: ServerResponse): void {
    json(res, 200, this.state())
  }

  async stop(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req)
    if (typeof body['stopped'] !== 'boolean') return badRequest(res, 'stopped must be a boolean')
    await this.activity.setStopped(body['stopped'])
    json(res, 200, this.state())
  }

  private access(): CuaAccessLike | undefined {
    const host = this.ctx as unknown as { get?: (name: string) => unknown }
    return host.get?.('cuaAccess') as CuaAccessLike | undefined
  }

  /** `GET /agents/screen/apps`: the apps the person allowed or refused. */
  async apps(res: ServerResponse): Promise<void> {
    const access = this.access()
    if (access === undefined) return json(res, 200, { object: 'list', available: false, persistent: false, data: [] })
    const state = await access.applications()
    const icons = await access.applicationIcons().catch(() => ({} as Record<string, string>))
    const row = (app: AppGrant, appState: 'allowed' | 'refused') => ({
      id: app.id, name: app.name, state: appState, icon: icons[app.iconPath ?? app.executablePath ?? ''] ?? null,
    })
    json(res, 200, {
      object: 'list', available: true, persistent: state.persistentAvailable,
      data: [...state.allowedApps.map(a => row(a, 'allowed')), ...state.blockedApps.map(a => row(a, 'refused'))],
    })
  }

  /** `DELETE /agents/screen/apps/{id}`: forget the decision, so the app is asked about again. */
  async revoke(res: ServerResponse, id: string): Promise<void> {
    const access = this.access()
    if (access === undefined) return notFound(res, 'Computer use is not available here.')
    await access.revoke(id)
    json(res, 200, { id, object: 'agent.screen.app', deleted: true })
  }

  /** `GET /agents/screen/system-input`. */
  systemInput(res: ServerResponse): void {
    const access = this.access()
    if (access === undefined) return json(res, 200, { allowed: false, writable: false })
    const config = access.systemInputConfiguration()
    json(res, 200, { allowed: config.blocked === false, writable: config.writable })
  }

  /** `POST /agents/screen/system-input`: allow or block requests to use the real mouse and keyboard. */
  async setSystemInput(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req)
    if (typeof body['allowed'] !== 'boolean') return badRequest(res, 'allowed must be a boolean')
    const access = this.access()
    if (access === undefined) return notFound(res, 'Computer use is not available here.')
    const config = access.systemInputConfiguration()
    if (!config.writable) return json(res, 409, { error: { type: 'invalid_request_error', code: 'not_writable', message: 'This setting cannot be changed here.' } })
    await access.setSystemInputBlocked(!body['allowed'])
    json(res, 200, { allowed: body['allowed'], writable: true })
  }
}

interface AppGrant { id: string; name: string; executablePath?: string | undefined; iconPath?: string | undefined }
/** The part of DSH's `cuaAccess` host service used here. */
export interface CuaAccessLike {
  applications(): Promise<{ allowedApps: readonly AppGrant[]; blockedApps: readonly AppGrant[]; persistentAvailable: boolean }>
  applicationIcons(): Promise<Record<string, string>>
  revoke(id: string): Promise<void>
  systemInputConfiguration(): { blocked: boolean | null; writable: boolean }
  setSystemInputBlocked(blocked: boolean): Promise<void>
}
