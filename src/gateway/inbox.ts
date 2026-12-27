/** `GET`/`POST /agents/snoozed`: what a person put out of sight in the Inbox until a time. */
import type { ServerResponse } from 'node:http'
import { AgentsApiRequestError } from '../errors.ts'
import { json, readBody, writeRequestError } from '../http.ts'
import type { Personal, Snooze } from '../personal.ts'
import type { Route } from './types.ts'

export function inboxRoutes(personal: Pick<Personal, 'snoozed' | 'snooze'>): Route[] {
  const answer = async (res: ServerResponse, work: Promise<Snooze[]>): Promise<void> => {
    try {
      json(res, 200, { object: 'list', data: await work })
    } catch (error: unknown) {
      if (!(error instanceof AgentsApiRequestError)) throw error
      writeRequestError(res, error)
    }
  }
  const pattern = '/agents/snoozed'
  return [
    { method: 'GET', pattern, handler: (_req, res, _url, _params, p) => answer(res, personal.snoozed(p.owner)) },
    { method: 'POST', pattern, handler: (req, res, _url, _params, p) => answer(res, readBody(req).then(body => personal.snooze(p.owner, body))) },
  ]
}
