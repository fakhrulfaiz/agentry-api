/** Running the service: storage, auto-delete, logs, tracing, metrics and health behind one object for the gateway. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { AgentsApiRequestError } from '../errors.ts'
import type { StoredSessionItem } from '../history/projector.ts'
import { SandboxServiceError, serviceAddress, type SandboxServices } from '../sandbox/services.ts'
import { openSecret, sealSecret } from '../secrets/seal.ts'
import type { Store } from '../store/store.ts'
import type { OAITurn } from '../types.ts'
import type { RecordTurnInput } from '../usage/service.ts'
import { DEFAULT_LOG_SETTINGS, LOG_LEVELS, type LogBook, type LogLevel, type LogSettings } from './logs.ts'
import { Metrics, type TurnResult } from './metrics.ts'
import type { SessionFiles } from './session-files.ts'
import { StorageService, type StorageDeps } from './storage.ts'
import { Tracer, turnTimes } from './tracing.ts'

const SEAL_OWNER = 'server'
const SEAL_NAME = 'tracing'
const GB = 1024 ** 3
/** Headers that belong to the request itself. */
const OWN_HEADERS = new Set(['host', 'content-type', 'content-length', 'connection', 'transfer-encoding'])

type Status = 'ok' | 'warning' | 'failed'
interface TracingBody extends Record<string, unknown> { enabled: boolean; url: string; header_names: string[]; include_text: boolean }
const NO_TRACING: TracingBody = { enabled: false, url: '', header_names: [], include_text: false }

export interface OperationsDeps extends Omit<StorageDeps, 'files'> {
  files: SessionFiles
  /** The attached store; undefined while it is not open. */
  attached: () => Store | undefined
  /** The log on disk; undefined when the host keeps none (tests). */
  logs: LogBook | undefined
  sandboxServices: SandboxServices | undefined
  activity: () => { running: number; waiting: number }
  secretsKey: string | undefined
  version: string
  fetch?: typeof fetch
}

const invalid = (message: string, code = 'invalid_value'): AgentsApiRequestError => new AgentsApiRequestError(message, 400, code)
const sha = (text: string): Buffer => createHash('sha256').update(text).digest()

function wholeNumber(value: unknown, field: string, from: number, to: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < from || value > to) throw invalid(`"${field}" must be a whole number from ${String(from)} to ${String(to)}`)
  return value
}

function truth(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw invalid(`"${field}" must be true or false`)
  return value
}

function headersOf(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('"headers" must be an object of names and values')
  const entries = Object.entries(value).map(([name, text]) => [name.trim(), typeof text === 'string' ? text.trim() : ''] as const)
  if (entries.length > 20) throw invalid('At most 20 headers')
  for (const [name, text] of entries) {
    if (!/^[\w!#$%&'*+.^`|~-]{1,100}$/u.test(name) || OWN_HEADERS.has(name.toLowerCase())) throw invalid(`"${name}" cannot be used as a header name`)
    if (text === '' || text.length > 4000 || !/^[\x20-\x7e]+$/u.test(text)) throw invalid(`The header "${name}" needs a value without line breaks or special characters`)
  }
  return Object.fromEntries(entries)
}

/** @returns the address traces go to; one without a path gets the usual `/v1/traces`. */
function tracesAddress(given: unknown): string {
  try {
    const url = serviceAddress(given)
    return new URL(url).pathname === '/' ? `${url}/v1/traces` : url
  } catch (error: unknown) {
    if (error instanceof SandboxServiceError) throw invalid(error.message, 'invalid_url')
    throw error
  }
}

const hostOf = (url: string): string => { try { return new URL(url).origin } catch { return '' } }

export class Operations {
  readonly storage: StorageService
  readonly metrics = new Metrics()
  readonly tracer: Tracer
  readonly #deps: OperationsDeps
  /** Hash of the metrics token; undefined while metrics are off. */
  #metricsHash: Buffer | undefined

  constructor(deps: OperationsDeps) {
    this.#deps = deps
    this.storage = new StorageService(deps)
    this.tracer = new Tracer({ version: deps.version, warn: deps.warn, ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }) })
  }

  get files(): SessionFiles {
    return this.#deps.files
  }

  get #store(): Store {
    return this.#deps.store()
  }

  /** Read the saved settings once the store is open. A setting that cannot be used is left off and named in the log. */
  async load(): Promise<void> {
    const settings = new Map((await this.#store.opsSettings.list('')).map(row => [row.key, row]))
    const logs = settings.get('logs')?.body as Partial<LogSettings> | undefined
    if (logs !== undefined) this.#deps.logs?.apply({ ...DEFAULT_LOG_SETTINGS, ...logs })
    const hash = settings.get('metrics')?.body['token_sha256']
    this.#metricsHash = typeof hash === 'string' ? Buffer.from(hash, 'hex') : undefined
    const tracing = settings.get('tracing')
    if (tracing !== undefined) {
      try {
        this.#useTracing(tracing.body as unknown as TracingBody, this.#open(tracing.sealed))
      } catch {
        this.#deps.warn('agents-api: tracing is off: its saved headers cannot be opened with this AGENTRY_SECRETS_KEY; type them again in Settings, Monitoring')
      }
    }
  }

  /** The hourly work: old chats and runs, then old log files. */
  async sweep(): Promise<void> {
    if (this.#deps.attached() === undefined) return
    await this.storage.sweep()
    await this.#deps.logs?.prune().catch((error: unknown) => { this.#deps.warn(`agents-api: old log files could not be removed: ${String(error)}`) })
  }

  /** What `/agents/storage` answers about the whole server. */
  async server(): Promise<Record<string, number | null>> {
    const [disk, database, logs] = await Promise.all([this.storage.disk(), this.#store.databaseInfo(), this.#deps.logs?.bytes() ?? 0])
    return { disk_free_bytes: disk?.free ?? null, disk_total_bytes: disk?.total ?? null, database_bytes: database.bytes, log_bytes: logs }
  }

  // ----- turns -----

  /** Count a finished turn, and send it as a trace when that is on. Never throws. */
  turnEnded(sessionId: string, agent: { id: string | null; name: string | undefined; model: string }, turn: OAITurn, items: readonly StoredSessionItem[], usage: Promise<RecordTurnInput | undefined>): void {
    // Otherwise only the person in the chat sees why.
    if (turn.status === 'failed') this.#deps.warn(`agents-api: an answer failed in ${sessionId}: ${(turn.error?.message ?? 'no reason given').slice(0, 500)}`)
    void (async () => {
      const spent = await usage.catch(() => undefined)
      const mine = items.filter(item => item.turn_id === turn.id)
      const failedOutputs = new Set(mine.flatMap(item => item.type === 'function_call_output' && item.status === 'failed' ? [item.call_id] : []))
      const calls = mine.filter(item => item.type === 'function_call' || item.type === 'command_execution')
      const { start, end } = turnTimes(turn, mine)
      this.metrics.turn({
        result: turn.status as TurnResult,
        seconds: turn.completed_at == null ? undefined : (end - start) / 1000,
        input: spent?.usage.input ?? 0, cached: spent?.usage.cached ?? 0, output: spent?.usage.output ?? 0,
        tools: calls.length,
        toolsFailed: calls.filter(item => item.status === 'failed' || (item.type === 'function_call' && failedOutputs.has(item.call_id))).length,
      })
      this.tracer.add({
        sessionId, agentId: agent.id, agentName: agent.name, model: spent?.model ?? agent.model, provider: spent?.provider ?? '', turn, items: mine,
        usage: spent === undefined ? undefined : { input: spent.usage.input, cached: spent.usage.cached, output: spent.usage.output },
      })
    })().catch((error: unknown) => { this.#deps.warn(`agents-api: a turn could not be counted: ${String(error)}`) })
  }

  // ----- health -----

  async health(): Promise<Record<string, unknown>> {
    const checks = await Promise.all([this.#database(), this.#disk(), this.#answers(), ...this.#sandboxes(), ...this.#tracing()])
    const worst = (['failed', 'warning'] as const).find(status => checks.some(check => check.status === status)) ?? 'ok'
    const [hour, day] = [this.metrics.recent(3_600_000), this.metrics.day()]
    return {
      object: 'health', version: this.#deps.version, started_at: Math.floor(this.metrics.startedAt / 1000), status: worst, checks,
      turns: { hour: { total: hour.total, failed: hour.failed }, day: { total: day.total, failed: day.failed } },
      turn_seconds: { p50: day.p50, p95: day.p95 },
      errors_day: this.#deps.logs?.errorsSince(86_400_000) ?? 0,
      ...this.#deps.activity(),
      memory_bytes: process.memoryUsage().rss,
    }
  }

  async #database(): Promise<{ id: string; status: Status; detail: string }> {
    const began = performance.now()
    try {
      const { name } = await this.#store.databaseInfo()
      const ms = Math.round(performance.now() - began)
      return { id: 'database', status: ms > 1000 ? 'warning' : 'ok', detail: `${name}, ${String(ms)} ms` }
    } catch (error: unknown) {
      return { id: 'database', status: 'failed', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  async #disk(): Promise<{ id: string; status: Status; detail: string }> {
    const disk = await this.storage.disk()
    if (disk === undefined) return { id: 'disk', status: 'warning', detail: 'The free space could not be read' }
    return { id: 'disk', status: disk.free < 0.5 * GB ? 'failed' : disk.free < 5 * GB ? 'warning' : 'ok', detail: `${(disk.free / GB).toFixed(1)} GB free of ${(disk.total / GB).toFixed(0)} GB` }
  }

  /** One failed answer is no illness; several, and more than one in five, are. */
  #answers(): { id: string; status: Status; detail: string } {
    const { total, failed } = this.metrics.recent(3_600_000)
    return { id: 'answers', status: failed >= 3 && failed / total > 0.2 ? 'warning' : 'ok', detail: `${String(failed)} of ${String(total)} failed in the last hour` }
  }

  #sandboxes(): Array<Promise<{ id: string; status: Status; detail: string }>> {
    const services = this.#deps.sandboxServices
    return (services?.list() ?? []).map(async ({ id, name }): Promise<{ id: string; status: Status; detail: string }> => {
      const answer = await services!.check(id)
      if (!answer.ok) return { id: `sandbox:${id}`, status: 'failed', detail: `${name}: ${answer.message}` }
      return answer.chat_helper === 'missing' ? { id: `sandbox:${id}`, status: 'warning', detail: `${name}: the chat helper is missing` } : { id: `sandbox:${id}`, status: 'ok', detail: name }
    })
  }

  #tracing(): Array<{ id: string; status: Status; detail: string }> {
    if (!this.tracer.on) return []
    const error = this.tracer.lastError
    return [error === null ? { id: 'tracing', status: 'ok', detail: 'On' } : { id: 'tracing', status: 'warning', detail: error }]
  }

  // ----- logs -----

  get logs(): LogBook {
    if (this.#deps.logs === undefined) throw new AgentsApiRequestError('This server keeps no log files', 501, 'logs_unavailable')
    return this.#deps.logs
  }

  async logSettings(): Promise<LogSettings & { bytes: number }> {
    return { ...this.logs.settings, bytes: await this.logs.bytes() }
  }

  async setLogSettings(body: Record<string, unknown>): Promise<void> {
    const next = this.logs.settings
    if ('level' in body) {
      if (!LOG_LEVELS.includes(body['level'] as LogLevel)) throw invalid(`"level" must be one of ${LOG_LEVELS.join(', ')}`)
      next.level = body['level'] as LogLevel
    }
    if ('keep_days' in body) next.keep_days = wholeNumber(body['keep_days'], 'keep_days', 1, 365)
    if ('max_mb' in body) next.max_mb = wholeNumber(body['max_mb'], 'max_mb', 10, 5000)
    await this.#store.opsSettings.put('logs', { body: { ...next }, sealed: null })
    this.logs.apply(next)
    await this.logs.prune()
  }

  // ----- tracing -----

  #seal(headers: Record<string, string>): string | null {
    if (Object.keys(headers).length === 0) return null
    if (this.#deps.secretsKey === undefined) throw new AgentsApiRequestError('Set AGENTRY_SECRETS_KEY on the server to save headers', 501, 'secrets_not_configured')
    return sealSecret(this.#deps.secretsKey, SEAL_OWNER, SEAL_NAME, JSON.stringify(headers))
  }

  #open(sealed: string | null): Record<string, string> {
    if (sealed === null) return {}
    if (this.#deps.secretsKey === undefined) throw new Error('no secrets key')
    return JSON.parse(openSecret(this.#deps.secretsKey, SEAL_OWNER, SEAL_NAME, sealed)) as Record<string, string>
  }

  #useTracing(body: TracingBody, headers: Record<string, string>): void {
    this.tracer.use(body.enabled && body.url !== '' ? { url: body.url, headers, withText: body.include_text } : undefined)
  }

  /** The saved tracing settings with `body` on top, and the headers that then go along. */
  async #tracingWith(body: Record<string, unknown>): Promise<{ next: TracingBody; headers: Record<string, string> }> {
    const row = await this.#store.opsSettings.get('tracing')
    const saved = { ...NO_TRACING, ...row?.body as Partial<TracingBody> | undefined }
    const next = { ...saved }
    if ('enabled' in body) next.enabled = truth(body['enabled'], 'enabled')
    if ('include_text' in body) next.include_text = truth(body['include_text'], 'include_text')
    if ('url' in body) next.url = body['url'] === '' ? '' : tracesAddress(body['url'])
    if (next.enabled && next.url === '') throw invalid('Enter the address traces go to', 'invalid_url')
    let headers: Record<string, string>
    if (body['headers'] !== undefined) {
      headers = headersOf(body['headers'])
    } else if (hostOf(next.url) !== hostOf(saved.url)) {
      // A key goes only to the place it was typed for.
      headers = {}
    } else {
      try {
        headers = this.#open(row?.sealed ?? null)
      } catch {
        throw invalid('The saved headers cannot be opened any more; type them again', 'headers_lost')
      }
    }
    next.header_names = Object.keys(headers)
    return { next, headers }
  }

  async tracing(): Promise<Record<string, unknown>> {
    const { enabled, url, header_names, include_text } = { ...NO_TRACING, ...(await this.#store.opsSettings.get('tracing'))?.body as Partial<TracingBody> | undefined }
    return { enabled, url, header_names, include_text, last_sent_at: this.tracer.lastSentAt, last_error: this.tracer.lastError }
  }

  async setTracing(body: Record<string, unknown>): Promise<void> {
    const { next, headers } = await this.#tracingWith(body)
    await this.#store.opsSettings.put('tracing', { body: next, sealed: this.#seal(headers) })
    this.#useTracing(next, headers)
  }

  async testTracing(body: Record<string, unknown>): Promise<Awaited<ReturnType<Tracer['test']>>> {
    const { next, headers } = await this.#tracingWith(body)
    if (next.url === '') throw invalid('Enter the address traces go to', 'invalid_url')
    return this.tracer.test({ url: next.url, headers })
  }

  // ----- metrics -----

  metricsState(): { enabled: boolean; path: string } {
    return { enabled: this.#metricsHash !== undefined, path: '/metrics' }
  }

  /** Turn `/metrics` on with a new token, answered only here, or off. */
  async setMetrics(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const enabled = truth(body['enabled'], 'enabled')
    const token = enabled ? `agm_${randomBytes(32).toString('base64url')}` : undefined
    const hash = token === undefined ? undefined : sha(token)
    await this.#store.opsSettings.put('metrics', { body: hash === undefined ? {} : { token_sha256: hash.toString('hex') }, sealed: null })
    this.#metricsHash = hash
    return { ...this.metricsState(), ...(token === undefined ? {} : { token }) }
  }

  /** What `GET /metrics` answers. */
  async scrape(authorization: string | undefined): Promise<{ status: 200 | 401 | 404; text: string }> {
    if (this.#metricsHash === undefined) return { status: 404, text: 'Not found\n' }
    const token = /^Bearer (\S+)$/iu.exec(authorization ?? '')?.[1]
    if (token === undefined || !timingSafeEqual(sha(token), this.#metricsHash)) return { status: 401, text: 'A bearer token is needed\n' }
    const disk = await this.storage.disk()
    const logs = this.#deps.logs
    return { status: 200, text: this.metrics.text({
      storeUp: this.#deps.attached() !== undefined, ...this.#deps.activity(),
      logErrors: logs?.errorsTotal ?? 0, logWarnings: logs?.warningsTotal ?? 0,
      ...(disk === undefined ? {} : { disk }),
    }, this.#deps.version) }
  }
}
