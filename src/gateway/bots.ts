/**
 * Owner-scoped HTTP routes for bot profiles.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { BotInputError, deleteBot, evolveAgentToBot, getBot, listBots, updateBotProfile } from '../bot-records.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam } from '../http.ts'
import type { BotProfile, BotUpdate } from '../types.ts'
import type { GatewayHost } from './host.ts'

/** @returns the public bot shape, without the internal owner id. */
function botWire(bot: BotProfile): Omit<BotProfile, 'owner_id'> {
  const out: Record<string, unknown> = { ...bot }
  delete out.owner_id
  return out as Omit<BotProfile, 'owner_id'>
}

/** `@returns` a 400 for invalid bot input, else false. */
function rejectInput(res: ServerResponse, error: unknown): boolean {
  if (!(error instanceof BotInputError)) throw error
  badRequest(res, error.message)
  return true
}

/** Bot profile CRUD. */
export class BotRoutes {
  constructor(private readonly host: Pick<GatewayHost, 'store'>) {}

  async list(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    listQuery(url)
    json(res, 200, { object: 'list', data: (await listBots(this.host.store, owner)).map(botWire) })
  }

  async get(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'bot_id')
    const bot = await getBot(this.host.store, owner, id)
    if (bot === undefined) {
      notFound(res, `Bot "${id}" not found`)
      return
    }
    json(res, 200, botWire(bot))
  }

  async create(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    const body = await readBody(req) as unknown as { source_agent_id?: unknown; handle?: unknown; name?: unknown; greeting?: unknown; social_prompt?: unknown }
    if (typeof body.source_agent_id !== 'string' || body.source_agent_id === '') {
      badRequest(res, 'Field "source_agent_id" is required')
      return
    }
    try {
      const bot = await evolveAgentToBot(this.host.store, owner, {
        source_agent_id: body.source_agent_id,
        ...(typeof body.handle === 'string' ? { handle: body.handle } : {}),
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.greeting === 'string' ? { greeting: body.greeting } : {}),
        ...(typeof body.social_prompt === 'string' ? { social_prompt: body.social_prompt } : {}),
      })
      json(res, 200, botWire(bot))
    } catch (error) {
      rejectInput(res, error)
    }
  }

  async update(req: IncomingMessage, res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'bot_id')
    const body = await readBody(req) as unknown as BotUpdate
    try {
      const bot = await updateBotProfile(this.host.store, owner, id, body)
      if (bot === undefined) {
        notFound(res, `Bot "${id}" not found`)
        return
      }
      json(res, 200, botWire(bot))
    } catch (error) {
      rejectInput(res, error)
    }
  }

  async delete(res: ServerResponse, params: Record<string, string>, owner: OwnerId): Promise<void> {
    const id = routeParam(params, 'bot_id')
    if (!await deleteBot(this.host.store, owner, id)) {
      notFound(res, `Bot "${id}" not found`)
      return
    }
    json(res, 200, { id, object: 'bot.deleted', deleted: true })
  }
}
