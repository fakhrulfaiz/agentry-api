/** `/agents/usage`, `/agents/usage/prices`, `/agents/usage/limits` and `/agents/problems` routes (owner scoped). */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { json, notFound, readBody, writeRequestError } from '../http.ts'
import type { ScheduleService } from '@deepseek-ai/dsh-schedule'
import type { Store } from '../store/store.ts'
import { validZone, zonedMidnight } from '../usage/periods.ts'
import type { ProblemsService } from '../usage/problems.ts'
import type { ProblemRow } from '../usage/types.ts'
import type { UsageService } from '../usage/service.ts'

export interface UsageRoutesDeps {
  usage: UsageService
  problems: ProblemsService
  store: () => Store
  /** Resumes the session so a message can go in. */
  ensureLive: (sessionId: string) => Promise<void>
  /** Starts a turn (refused with 429 when a limit is reached). */
  triggerTurn: (sessionId: string, text: string) => Promise<void>
  schedule: () => ScheduleService | undefined
  /** Models of the owner's saved agents, for the price table. */
  configuredModels: (owner: OwnerId) => Promise<Array<{ model: string; provider: string }>>
}

const GROUPS = new Set(['day', 'model', 'agent', 'bot', 'session'])
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u

/** Run `work`, answering an `AgentsApiRequestError` as its JSON error. */
async function guarded(res: ServerResponse, work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (error: unknown) {
    if (error instanceof AgentsApiRequestError) writeRequestError(res, error)
    else throw error
  }
}

/** A unix-seconds integer, a `YYYY-MM-DD` date (start of that day in `zone`; `end` makes it the start of the next), or an ISO time. */
function parseTime(raw: string | null, field: string, zone: string, end: boolean): number | undefined {
  if (raw === null || raw === '') return undefined
  if (/^\d+$/u.test(raw)) return Number(raw)
  const date = DATE_ONLY.exec(raw)
  if (date !== null) return zonedMidnight(Number(date[1]), Number(date[2]), Number(date[3]) + (end ? 1 : 0), zone)
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) throw new AgentsApiRequestError(`"${field}" must be unix seconds, YYYY-MM-DD or an ISO time`, 400, 'invalid_value')
  return Math.floor(parsed / 1000)
}

export class UsageRoutes {
  constructor(private readonly deps: UsageRoutesDeps) {}

  async report(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    await guarded(res, async () => {
      const group = url.searchParams.get('group') ?? 'day'
      if (!GROUPS.has(group)) throw new AgentsApiRequestError('"group" must be day, model, agent, bot or session', 400, 'invalid_value')
      const tz = url.searchParams.get('tz') ?? 'UTC'
      if (!validZone(tz)) throw new AgentsApiRequestError(`Unknown time zone "${tz}"`, 400, 'invalid_value')
      const from = parseTime(url.searchParams.get('from'), 'from', tz, false)
      const to = parseTime(url.searchParams.get('to'), 'to', tz, true)
      json(res, 200, await this.deps.usage.report(owner, { group: group as 'day', tz, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }))
    })
  }

  async prices(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, { object: 'list', data: await this.deps.usage.prices(owner, await this.deps.configuredModels(owner)) })
  }

  async putPrice(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    await guarded(res, async () => {
      await this.deps.usage.setPrice(owner, await readBody(req))
      await this.prices(res, owner)
    })
  }

  async limits(res: ServerResponse, owner: OwnerId): Promise<void> {
    json(res, 200, await this.deps.usage.limits(owner))
  }

  async putLimits(req: IncomingMessage, res: ServerResponse, owner: OwnerId): Promise<void> {
    await guarded(res, async () => { json(res, 200, await this.deps.usage.setLimits(owner, await readBody(req))) })
  }

  async list(res: ServerResponse, url: URL, owner: OwnerId): Promise<void> {
    const state = url.searchParams.get('state') === 'all' ? 'all' : 'open'
    json(res, 200, { object: 'list', data: (await this.deps.problems.list(owner, state)).map(row => this.deps.problems.wire(row)) })
  }

  async dismiss(res: ServerResponse, owner: OwnerId, id: string): Promise<void> {
    const row = await this.deps.problems.dismiss(owner, id)
    if (row === undefined) notFound(res, `Problem "${id}" not found`)
    else json(res, 200, this.deps.problems.wire(row))
  }

  /** `turn_failed`: send the failed turn's input again as a new turn. `schedule_failed`: run the task now. */
  async retry(res: ServerResponse, owner: OwnerId, id: string): Promise<void> {
    await guarded(res, async () => {
      json(res, 200, this.deps.problems.wire(await this.retryProblem(owner, id)))
    })
  }

  /**
   * Retry or run a problem's work again and close it.
   * @returns the closed problem.
   * @throws AgentsApiRequestError 404 when the problem or its chat is gone, 409 when it is closed or the task is running, 400 when it cannot be retried.
   */
  async retryProblem(owner: OwnerId, id: string): Promise<ProblemRow> {
    const row = await this.deps.problems.get(owner, id)
    if (row === undefined) throw new AgentsApiRequestError(`Problem "${id}" not found`, 404, 'not_found')
    if (row.dismissedAt !== null || row.resolvedAt !== null) throw new AgentsApiRequestError('This problem is already closed', 409, 'problem_closed')
    if (row.kind === 'turn_failed' && row.sessionId !== null && row.data?.retry_text !== undefined && row.botId === null) {
      if (await this.deps.store().sessions.get(row.sessionId, owner) === undefined) throw new AgentsApiRequestError('The chat no longer exists', 404, 'not_found')
      await this.deps.ensureLive(row.sessionId)
      await this.deps.triggerTurn(row.sessionId, row.data.retry_text)
    } else if (row.kind === 'schedule_failed' && row.taskId !== null) {
      const service = this.deps.schedule()
      if (service === undefined) throw new AgentsApiRequestError('Scheduled tasks are not available', 503, 'schedule_unavailable')
      const result = await service.run({ id: row.taskId as never })
      if ('code' in result) throw new AgentsApiRequestError(result.code === 'schedule_execution_pending' ? 'The task already has a run in progress' : 'The task no longer exists', result.code === 'schedule_execution_pending' ? 409 : 404, result.code)
    } else {
      throw new AgentsApiRequestError('This problem cannot be retried', 400, 'not_retryable')
    }
    await this.deps.problems.resolve(owner, { kinds: [row.kind], key: row.key })
    return { ...row, resolvedAt: this.deps.problems.now() }
  }

}

