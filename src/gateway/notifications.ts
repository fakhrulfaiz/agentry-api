/** `/agents/notifications`: the owner's Notifier settings and a test message. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { json, readBody, writeRequestError } from '../http.ts'
import type { Notifier } from '../notify/service.ts'

export class NotificationRoutes {
  constructor(private readonly notifier: Notifier) {}

  async get(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, await this.notifier.settings(owner))
  }

  async put(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req)
    try {
      json(res, 200, await this.notifier.update(owner, body))
    } catch (error: unknown) {
      if (error instanceof AgentsApiRequestError) writeRequestError(res, error)
      else throw error
    }
  }

  async test(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { sent: await this.notifier.test(owner) })
  }
}
