/** `/agents/notifications`: the owner's Notifier settings, the browsers that show notifications, and a test message. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { json, readBody, writeRequestError } from '../http.ts'
import type { Notifier } from '../notify/service.ts'
import type { NotificationSettings } from '../notify/types.ts'

export class NotificationRoutes {
  constructor(private readonly notifier: Notifier) {}

  async get(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, await this.notifier.settings(owner))
  }

  put(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    return this.#change(req, res, body => this.notifier.update(owner, body))
  }

  addDevice(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    return this.#change(req, res, body => this.notifier.addDevice(owner, body))
  }

  async removeDevice(res: ServerResponse, owner: OwnerId, id: string): Promise<void> {
    json(res, 200, await this.notifier.removeDevice(owner, id))
  }

  async #change(req: IncomingMessage, res: ServerResponse, change: (body: Record<string, unknown>) => Promise<NotificationSettings>): Promise<void> {
    const body = await readBody(req)
    try {
      json(res, 200, await change(body))
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) writeRequestError(res, error)
      else throw error
    }
  }

  async test(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { sent: await this.notifier.test(owner) })
  }
}
