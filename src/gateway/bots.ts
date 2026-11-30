/**
 * Owner-scoped HTTP routes for bot profiles.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { BotInputError, deleteBot, evolveAgentToBot, getBot, listBots, updateBotProfile } from '../bot-records.ts'
import { badRequest, json, listQuery, notFound, readBody, routeParam } from '../http.ts'
import { removeBotFromRooms } from '../room-routing.ts'
import type { BotPresence, BotProfile, BotUpdate } from '../types.ts'
import type { GatewayHost } from './host.ts'

/** @returns the public bot shape, without the internal owner id. */
function botWire(bot: BotProfile): Omit<BotProfile, 'owner_id'> {
  const out: Record<string, unknown> = { ...bot }
  delete out.owner_id
  out.environment_id = bot.environment_id ?? null
  return out as Omit<BotProfile, 'owner_id'>
}

/** `@returns` a 400 for invalid bot input, else false. */
function rejectInput(res: ServerResponse, error: unknown): boolean {
  if (!(error instanceof BotInputError)) throw error
  badRequest(res, error.message)
  return true
}

const PRESENCE_VALUES: readonly string[] = ['available', 'working', 'needs_you', 'paused']

/**
 * Body schema for `POST /bots/{id}/update`. Unknown keys are ignored; a wrong
 * type for a known key is a 400 rather than a runtime failure in the service.
 * @param input - parsed JSON body.
 * @returns only the fields the caller supplied.
 */
function parseBotUpdateBody(input: unknown): BotUpdate {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BotInputError('body must be an object')
  }
  const body = input as Record<string, unknown>
  const patch: BotUpdate = {}
  for (const field of ['name', 'handle', 'icon', 'color'] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new BotInputError(`${field} must be a string`)
    patch[field] = value
  }
  for (const field of ['greeting', 'social_prompt'] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (value !== null && typeof value !== 'string') throw new BotInputError(`${field} must be a string or null`)
    patch[field] = value
  }
  if (body.presence !== undefined) {
    if (typeof body.presence !== 'string' || !PRESENCE_VALUES.includes(body.presence)) {
      throw new BotInputError('presence must be available, working, needs_you or paused')
    }
    patch.presence = body.presence as BotPresence
  }
  if (body.contact_scope !== undefined) {
    if (body.contact_scope !== null && (!Array.isArray(body.contact_scope) || !body.contact_scope.every(value => typeof value === 'string'))) {
      throw new BotInputError('contact_scope must be null or an array of bot ids')
    }
    patch.contact_scope = body.contact_scope as string[] | null
  }
  if (body.environment_id !== undefined) {
    if (body.environment_id !== null && typeof body.environment_id !== 'string') {
      throw new BotInputError('environment_id must be a string or null')
    }
    patch.environment_id = body.environment_id
  }
  return patch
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
    try {
      const patch = parseBotUpdateBody(await readBody(req))
      const bot = await updateBotProfile(this.host.store, owner, id, patch)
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
    if (await getBot(this.host.store, owner, id) === undefined) {
      notFound(res, `Bot "${id}" not found`)
      return
    }
    await removeBotFromRooms(this.host.store, owner, id)
    if (!await deleteBot(this.host.store, owner, id)) {
      notFound(res, `Bot "${id}" not found`)
      return
    }
    json(res, 200, { id, object: 'bot.deleted', deleted: true })
  }
}
