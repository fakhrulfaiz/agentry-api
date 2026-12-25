/**
 * The usage ledger and spending limits: one row per finished turn priced at write time (owner override, then the
 * DSH catalog, else unpriced), reports, prices, and the limit check run before a turn starts. Limit periods are UTC.
 */

import type { OwnerId } from '../auth/authenticator.ts'
import { AgentsApiRequestError } from '../errors.ts'
import { builtinAgent } from '../builtin-agents.ts'
import type { Store } from '../store/store.ts'
import type { CatalogPrice, CatalogPriceRow } from './catalog-price.ts'
import { dayKeyIn, monthStartIn, previousMonthStartIn, utcDayKey, utcDayStart, utcMonthStart, validZone, zonedMidnight } from './periods.ts'
import type { ProblemsService, SessionInfo } from './problems.ts'
import type { PriceOverride, UsageEventRow, UsageLimits, UsageSource } from './types.ts'

/** A turn was refused because a spending limit is reached: HTTP 429 `usage_limit_reached`. */
export class UsageLimitError extends AgentsApiRequestError {
  /** @param message - names the limit, shown as is. @param scope - which limit: `daily`, `monthly`, `bot:<id>` or `agent:<id>`. */
  constructor(message: string, readonly scope: string) {
    super(message, 429, 'usage_limit_reached')
    this.name = 'UsageLimitError'
  }
}

export interface UsageDeps {
  store: () => Store
  problems: ProblemsService
  /** Loads the DSH catalog price lookup once; `undefined` when the host has none. */
  catalog?: () => Promise<CatalogPrice | undefined>
  /** Milliseconds; tests replace it. */
  now?: () => number
  /** Which optional features are on; with `bots` off the bot report group and per-bot limits are empty. */
  features?: import('../features.ts').Features
  /** The default model name, for the price table. */
  warn: (message: string) => void
}

/** What one finished turn used. */
export interface TurnUsage {
  input: number
  cached: number
  output: number
  reasoning: number
}

export interface RecordTurnInput {
  owner: OwnerId
  sessionId: string
  turnId: string
  agentId: string | null
  botId: string | null
  model: string
  provider: string
  usage: TurnUsage
  source: UsageSource
}

type PriceSource = 'catalog' | 'custom' | 'none'
interface Effective { row: CatalogPriceRow | undefined; source: PriceSource }

const RETENTION_SECONDS = 400 * 86_400
const NO_LIMITS: UsageLimits = { daily_usd: null, monthly_usd: null, per_bot: {}, per_agent: {}, warn_at: 0.8 }

const money = (value: number): string => `$${value.toFixed(2)}`

/** @returns `value` when it is null or a finite number of at least 0. @throws AgentsApiRequestError 400 otherwise. */
function amount(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new AgentsApiRequestError(`"${field}" must be a number of 0 or more, or null`, 400, 'invalid_value')
  return value
}

/** @returns the per-id daily limits from a request body. */
function scopedLimits(value: unknown, field: string): Record<string, { daily_usd: number | null }> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new AgentsApiRequestError(`"${field}" must be an object`, 400, 'invalid_value')
  const out: Record<string, { daily_usd: number | null }> = {}
  for (const [id, entry] of Object.entries(value)) {
    const daily = amount((entry as { daily_usd?: unknown } | null)?.daily_usd, `${field}.${id}.daily_usd`)
    if (daily !== null) out[id] = { daily_usd: daily }
  }
  return out
}

export class UsageService {
  readonly #deps: UsageDeps
  #catalog: Promise<CatalogPrice | undefined> | undefined
  #prunedAt = 0
  readonly #pending = new Set<Promise<unknown>>()

  constructor(deps: UsageDeps) {
    this.#deps = deps
  }

  #nowSec(): number {
    return Math.floor((this.#deps.now?.() ?? Date.now()) / 1000)
  }

  /** Resolves when the background work of every `recordTurn` call so far is done (tests await it). */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending])
  }

  /** Record a finished turn in the background; a failure is logged, never thrown into the event path. */
  recordInBackground(input: Promise<RecordTurnInput | undefined>): void {
    const work = input.then(async (resolved) => { if (resolved !== undefined) await this.recordTurn(resolved) }).catch((error: unknown) => { this.#deps.warn(`agents-api: usage record failed: ${error instanceof Error ? error.message : String(error)}`) })
    this.#pending.add(work)
    void work.finally(() => { this.#pending.delete(work) })
  }

  async #catalogPrice(provider: string, model: string): Promise<CatalogPriceRow | undefined> {
    this.#catalog ??= this.#deps.catalog?.() ?? Promise.resolve(undefined)
    return (await this.#catalog)?.(provider, model)
  }

  async #effective(owner: OwnerId, provider: string, model: string, overrides?: PriceOverride[]): Promise<Effective> {
    const custom = (overrides ?? await this.#deps.store().usage.listPrices(owner)).find(row => row.model === model)
    if (custom !== undefined && custom.input !== null && custom.output !== null) {
      return { source: 'custom', row: { input: custom.input, output: custom.output, cachedInput: custom.cachedInput ?? custom.input } }
    }
    const row = await this.#catalogPrice(provider, model)
    return row === undefined ? { row: undefined, source: 'none' } : { row, source: 'catalog' }
  }

  /**
   * Write the ledger row of a finished turn (idempotent per turn) and check the warning thresholds.
   * @returns whether a row was added.
   */
  async recordTurn(input: RecordTurnInput): Promise<boolean> {
    const store = this.#deps.store()
    const { usage } = input
    if (usage.input + usage.output === 0) return false
    const price = (await this.#effective(input.owner, input.provider, input.model)).row
    const cached = Math.min(usage.cached, usage.input)
    const costUsd = price === undefined ? null : ((usage.input - cached) * price.input + cached * price.cachedInput + usage.output * price.output) / 1_000_000
    const added = await store.usage.record({
      id: `usage_${input.sessionId}_${input.turnId}`, owner: input.owner, at: this.#nowSec(), sessionId: input.sessionId, turnId: input.turnId,
      agentId: input.agentId, botId: input.botId, model: input.model, provider: input.provider, inputTokens: usage.input, cachedTokens: cached,
      outputTokens: usage.output, reasoningTokens: usage.reasoning, costUsd, source: input.source,
    })
    if (added) await this.#warnIfNeeded(input.owner, input.agentId, input.botId)
    const now = this.#deps.now?.() ?? Date.now()
    if (now - this.#prunedAt > 3_600_000) {
      this.#prunedAt = now
      await store.usage.prune(this.#nowSec() - RETENTION_SECONDS)
    }
    return added
  }

  // ----- limits -----

  async limits(owner: OwnerId): Promise<UsageLimits> {
    return (await this.#deps.store().usage.getSettings(owner)).limits
  }

  /** Replace the limit fields present in `body`; the rest stay. Raising a limit closes the open `limit_reached` problems. */
  async setLimits(owner: OwnerId, body: Record<string, unknown>): Promise<UsageLimits> {
    const store = this.#deps.store()
    const settings = await store.usage.getSettings(owner)
    const next: UsageLimits = { ...settings.limits }
    if ('daily_usd' in body) next.daily_usd = amount(body['daily_usd'], 'daily_usd')
    if ('monthly_usd' in body) next.monthly_usd = amount(body['monthly_usd'], 'monthly_usd')
    if ('per_bot' in body) next.per_bot = scopedLimits(body['per_bot'], 'per_bot')
    if ('per_agent' in body) next.per_agent = scopedLimits(body['per_agent'], 'per_agent')
    if ('warn_at' in body) {
      const warn = body['warn_at']
      if (typeof warn !== 'number' || !(warn > 0 && warn <= 1)) throw new AgentsApiRequestError('"warn_at" must be a number above 0 and at most 1', 400, 'invalid_value')
      next.warn_at = warn
    }
    await store.usage.putSettings(owner, { limits: next, warned: settings.warned })
    await this.#deps.problems.resolve(owner, { kinds: ['limit_reached'] })
    return next
  }

  /** @returns the limits that apply to this scope, with the period start each is measured from. */
  async #applicable(owner: OwnerId, agentId: string | null, botId: string | null, names: { bot?: string; agent?: string }): Promise<{ limits: UsageLimits; list: Array<{ scope: string; label: string; limit: number; since: number; spend: { botId?: string; agentId?: string }; period: string; kind: 'daily' | 'monthly' }>; settings: Awaited<ReturnType<Store['usage']['getSettings']>> }> {
    const settings = await this.#deps.store().usage.getSettings(owner)
    const { limits } = settings
    const now = this.#nowSec()
    const day = utcDayStart(now)
    const month = utcMonthStart(now)
    const dayKey = utcDayKey(now)
    const list: Array<{ scope: string; label: string; limit: number; since: number; spend: { botId?: string; agentId?: string }; period: string; kind: 'daily' | 'monthly' }> = []
    const botLimit = botId === null || this.#deps.features?.enabled('bots') === false ? undefined : limits.per_bot[botId]?.daily_usd
    if (botId !== null && botLimit !== undefined && botLimit !== null) list.push({ scope: `bot:${botId}`, label: `${names.bot ?? 'This bot'}'s daily limit`, limit: botLimit, since: day, spend: { botId }, period: dayKey, kind: 'daily' })
    const agentLimit = agentId === null ? undefined : limits.per_agent[agentId]?.daily_usd
    if (agentId !== null && agentLimit !== undefined && agentLimit !== null) list.push({ scope: `agent:${agentId}`, label: `${names.agent ?? 'This agent'}'s daily limit`, limit: agentLimit, since: day, spend: { agentId }, period: dayKey, kind: 'daily' })
    if (limits.daily_usd !== null) list.push({ scope: 'daily', label: 'Daily limit', limit: limits.daily_usd, since: day, spend: {}, period: dayKey, kind: 'daily' })
    if (limits.monthly_usd !== null) list.push({ scope: 'monthly', label: 'Monthly limit', limit: limits.monthly_usd, since: month, spend: {}, period: dayKey.slice(0, 7), kind: 'monthly' })
    return { limits, list, settings }
  }

  /**
   * Refuse a new turn when a money limit is reached. Unpriced usage counts nothing. A turn already running is never touched.
   * @param scope - owner, agent and bot of the turn, with the names for the message.
   * @param opts - `sessionId` and `problem: true` make a refusal a `limit_reached` problem (scheduled runs and bots).
   * @throws UsageLimitError 429 `usage_limit_reached`.
   */
  async assertCanStart(scope: { owner: OwnerId; agentId: string | null; botId: string | null; agentName?: string; botName?: string }, opts: { sessionId?: string; problem?: boolean } = {}): Promise<void> {
    const { list } = await this.#applicable(scope.owner, scope.agentId, scope.botId, { ...(scope.botName === undefined ? {} : { bot: scope.botName }), ...(scope.agentName === undefined ? {} : { agent: scope.agentName }) })
    for (const entry of list) {
      if (await this.#deps.store().usage.spend(scope.owner, entry.since, entry.spend) < entry.limit) continue
      const message = entry.kind === 'monthly'
        ? `Monthly limit of ${money(entry.limit)} reached; resets on the 1st (UTC)`
        : `${entry.label} of ${money(entry.limit)} reached${entry.scope.includes(':') ? '' : '; resets at midnight (UTC)'}`
      if (opts.problem === true) {
        await this.#deps.problems.raise(scope.owner, {
          kind: 'limit_reached', key: `limit:${entry.scope}:${entry.period}`, title: message, detail: '',
          ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }), agentId: scope.agentId, botId: scope.botId,
        })
      }
      throw new UsageLimitError(message, entry.scope)
    }
  }

  /** Like `assertCanStart` for an existing session; a session without an index row is not checked. */
  async checkSession(sessionId: string, opts: { problem?: boolean } = {}): Promise<void> {
    const info: SessionInfo | undefined = await this.#deps.problems.describe(sessionId)
    if (info === undefined) return
    const agent = info.agentId === null ? undefined : (await this.#deps.store().agents.get(info.owner, info.agentId))?.name ?? undefined
    await this.assertCanStart(
      { owner: info.owner, agentId: info.agentId, botId: info.botId, botName: info.name, ...(agent === undefined ? {} : { agentName: agent }) },
      { sessionId, ...(opts.problem === undefined ? {} : { problem: opts.problem }) },
    )
  }

  /** Raise `limit_warning` once per period for each limit that has passed `warn_at`. */
  async #warnIfNeeded(owner: OwnerId, agentId: string | null, botId: string | null): Promise<void> {
    const store = this.#deps.store()
    const bot = botId === null ? undefined : (await store.bots.get(owner, botId))?.name
    const agent = agentId === null ? undefined : (await store.agents.get(owner, agentId))?.name ?? undefined
    const { limits, list, settings } = await this.#applicable(owner, agentId, botId, { ...(bot === undefined ? {} : { bot }), ...(agent === undefined ? {} : { agent }) })
    const now = this.#nowSec()
    const currentDay = utcDayKey(now)
    const warned: Record<string, true> = {}
    for (const key of Object.keys(settings.warned)) if (key.endsWith(`:${currentDay}`) || key.endsWith(`:${currentDay.slice(0, 7)}`)) warned[key] = true
    let changed = Object.keys(warned).length !== Object.keys(settings.warned).length
    const percent = Math.round(limits.warn_at * 100)
    for (const entry of list) {
      const key = `${entry.scope}:${entry.period}`
      if (warned[key] === true || entry.limit <= 0) continue
      const spent = await store.usage.spend(owner, entry.since, entry.spend)
      if (spent / entry.limit < limits.warn_at) continue
      warned[key] = true
      changed = true
      const title = entry.scope === 'daily' ? `You've used ${String(percent)}% of today's limit`
        : entry.scope === 'monthly' ? `You've used ${String(percent)}% of this month's limit`
          : `${entry.label.replace(/'s daily limit$/u, '')} has used ${String(percent)}% of its daily limit`
      await this.#deps.problems.raise(owner, { kind: 'limit_warning', key: `warn:${key}`, title, detail: `${money(spent)} of ${money(entry.limit)} spent.`, agentId: entry.scope.startsWith('agent:') ? agentId : null, botId: entry.scope.startsWith('bot:') ? botId : null })
    }
    if (changed) await store.usage.putSettings(owner, { limits: settings.limits, warned })
  }

  // ----- prices -----

  /** The prices of every model the owner has used or configured. */
  async prices(owner: OwnerId, configured: ReadonlyArray<{ model: string; provider: string }> = []): Promise<Array<{ model: string; provider: string; input: number | null; output: number | null; cached_input: number | null; source: PriceSource }>> {
    const store = this.#deps.store()
    const overrides = await store.usage.listPrices(owner)
    const found = new Map<string, string>()
    for (const row of configured) found.set(row.model, row.provider)
    for (const row of await store.usage.models(owner)) found.set(row.model, row.provider)
    for (const row of overrides) if (!found.has(row.model)) found.set(row.model, row.provider)
    const out = []
    for (const [model, provider] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
      const effective = await this.#effective(owner, provider, model, overrides)
      out.push({ model, provider, input: effective.row?.input ?? null, output: effective.row?.output ?? null, cached_input: effective.row?.cachedInput ?? null, source: effective.source })
    }
    return out
  }

  /** Set an override, or clear it when all three prices are null. */
  async setPrice(owner: OwnerId, body: Record<string, unknown>): Promise<void> {
    const model = body['model']
    if (typeof model !== 'string' || model.trim() === '') throw new AgentsApiRequestError('"model" is required', 400, 'invalid_value')
    const input = amount(body['input'], 'input')
    const output = amount(body['output'], 'output')
    const cachedInput = amount(body['cached_input'], 'cached_input')
    const store = this.#deps.store()
    if (input === null && output === null && cachedInput === null) {
      await store.usage.deletePrice(owner, model)
      return
    }
    if (input === null || output === null) throw new AgentsApiRequestError('"input" and "output" are both needed for a custom price', 400, 'invalid_value')
    const known = (await store.usage.models(owner)).find(row => row.model === model)
    await store.usage.putPrice(owner, { model, provider: known?.provider ?? '', input, output, cachedInput })
  }

  // ----- report -----

  /**
   * Usage grouped for the Usage page.
   * @param query - `from` and `to` (unix seconds; default: this month in `tz` until now), `group`, `tz` (IANA, default UTC).
   */
  async report(owner: OwnerId, query: { from?: number; to?: number; group: 'day' | 'model' | 'agent' | 'bot' | 'session'; tz?: string }): Promise<Record<string, unknown>> {
    const store = this.#deps.store()
    const zone = query.tz ?? 'UTC'
    if (!validZone(zone)) throw new AgentsApiRequestError(`Unknown time zone "${zone}"`, 400, 'invalid_value')
    const now = this.#nowSec()
    const from = query.from ?? monthStartIn(now, zone)
    const to = query.to ?? now + 1
    if (to <= from) throw new AgentsApiRequestError('"to" must be after "from"', 400, 'invalid_value')
    const events = await store.usage.list(owner, from, to)
    const total = { cost_usd: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0, turns: 0, unpriced_turns: 0 }
    interface Acc { key: string; cost: number; priced: number; input: number; output: number; cached: number; turns: number }
    const groups = new Map<string, Acc>()
    const keyOf = (event: UsageEventRow): string | undefined => {
      switch (query.group) {
        case 'day': return dayKeyIn(event.at, zone)
        case 'model': return event.model
        case 'agent': return event.agentId ?? ''
        case 'bot': return this.#deps.features?.enabled('bots') === false ? undefined : event.botId ?? undefined
        case 'session': return event.sessionId
      }
    }
    for (const event of events) {
      total.turns += 1
      total.input_tokens += event.inputTokens
      total.output_tokens += event.outputTokens
      total.cached_tokens += event.cachedTokens
      if (event.costUsd === null) total.unpriced_turns += 1
      else total.cost_usd += event.costUsd
      const key = keyOf(event)
      if (key === undefined) continue
      const acc = groups.get(key) ?? { key, cost: 0, priced: 0, input: 0, output: 0, cached: 0, turns: 0 }
      acc.turns += 1
      acc.input += event.inputTokens
      acc.output += event.outputTokens
      acc.cached += event.cachedTokens
      if (event.costUsd !== null) { acc.cost += event.costUsd; acc.priced += 1 }
      groups.set(key, acc)
    }
    if (query.group === 'day') {
      // Every day of the range appears, so a chart has no gaps (at most 400 of them).
      for (let at = from, guard = 0; at < to && guard < 401; guard += 1) {
        const key = dayKeyIn(at, zone)
        if (!groups.has(key)) groups.set(key, { key, cost: 0, priced: 0, input: 0, output: 0, cached: 0, turns: 0 })
        const [y, m, d] = key.split('-').map(Number) as [number, number, number]
        at = zonedMidnight(y, m, d + 1, zone)
      }
    }
    let rows = [...groups.values()]
    rows = query.group === 'day' ? rows.sort((a, b) => a.key.localeCompare(b.key)) : rows.sort((a, b) => b.cost - a.cost || b.input + b.output - (a.input + a.output))
    if (query.group === 'session') rows = rows.slice(0, 100)
    const labels = await this.#labels(owner, query.group, rows.map(row => row.key))
    return {
      object: 'list', from, to, total,
      data: rows.map(row => ({
        key: row.key, label: labels.get(row.key) ?? row.key,
        cost_usd: row.turns > 0 && row.priced === 0 ? null : row.cost,
        input_tokens: row.input, output_tokens: row.output, cached_tokens: row.cached, turns: row.turns, unpriced_turns: row.turns - row.priced,
      })),
    }
  }

  async #labels(owner: OwnerId, group: string, keys: string[]): Promise<Map<string, string>> {
    const store = this.#deps.store()
    const labels = new Map<string, string>()
    if (group === 'agent') {
      for (const key of keys) {
        if (key === '') { labels.set(key, 'Unsaved agent'); continue }
        const name = builtinAgent(key, '')?.name ?? (await store.agents.get(owner, key))?.name ?? undefined
        if (name !== undefined) labels.set(key, name)
      }
    } else if (group === 'bot') {
      for (const key of keys) {
        const name = (await store.bots.get(owner, key))?.name
        if (name !== undefined) labels.set(key, name)
      }
    }
    return labels
  }

  /** @returns the first second of last month in `zone`, and this month's, for range pickers and tests. */
  monthBounds(zone = 'UTC'): { lastMonth: number; thisMonth: number } {
    const now = this.#nowSec()
    return { lastMonth: previousMonthStartIn(now, zone), thisMonth: monthStartIn(now, zone) }
  }
}

export { NO_LIMITS }
