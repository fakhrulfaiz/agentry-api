/** `GET`/`POST /agents/screen`: whether a bot is using this computer's screen, and the tray's Stop for all screen use. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { badRequest, json, readBody } from '../http.ts'
import { screenActivity, type ScreenActivity } from '../screen/computer-use.ts'

export class ScreenRoutes {
  constructor(private readonly ctx: Context, private readonly activity: ScreenActivity = screenActivity) {}

  private state(): Record<string, unknown> {
    return { object: 'agent.screen', available: this.activity.available(this.ctx), busy: this.activity.busy(), stopped: this.activity.stopped, session_id: this.activity.sessionId() }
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
}
