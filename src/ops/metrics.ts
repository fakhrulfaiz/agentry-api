/**
 * Numbers about the running service: counters and times for `/metrics` (Prometheus text) and the health page. In
 * memory, from the start of the process. Labels never hold a person, a chat, an agent or an address.
 */

/** Upper bounds in seconds. */
const HTTP_BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]
const TURN_BUCKETS = [1, 2.5, 5, 10, 30, 60, 120, 300, 900, 3600]
const DAY_MS = 86_400_000

export type TurnResult = 'completed' | 'failed' | 'cancelled'

class Histogram {
  readonly counts: number[]
  sum = 0
  count = 0
  constructor(readonly bounds: readonly number[]) {
    this.counts = bounds.map(() => 0)
  }

  add(value: number): void {
    this.sum += value
    this.count += 1
    this.bounds.forEach((bound, index) => { if (value <= bound) this.counts[index]! += 1 })
  }
}

type Labels = Record<string, string>
const labelText = (labels: Labels): string => {
  const parts = Object.entries(labels).map(([name, value]) => `${name}="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', ' ')}"`)
  return parts.length === 0 ? '' : `{${parts.join(',')}}`
}

/** What is read at the moment of asking. */
export interface Gauges {
  storeUp: boolean
  running: number
  waiting: number
  logErrors: number
  logWarnings: number
  disk?: { free: number; total: number }
}

export class Metrics {
  readonly startedAt: number
  readonly #now: () => number
  readonly #requests = new Map<string, { labels: Labels; count: number }>()
  readonly #http = new Map<string, { labels: Labels; histogram: Histogram }>()
  readonly #turns = new Map<TurnResult, number>([['completed', 0], ['failed', 0], ['cancelled', 0]])
  readonly #turnSeconds = new Histogram(TURN_BUCKETS)
  readonly #tokens = new Map<string, number>([['input', 0], ['cached', 0], ['output', 0]])
  readonly #tools = new Map<string, number>([['completed', 0], ['failed', 0]])
  #recent: Array<{ at: number; result: TurnResult; seconds: number | undefined }> = []

  constructor(now: () => number = Date.now) {
    this.#now = now
    this.startedAt = now()
  }

  /** @param route - the route's pattern, never the address asked for. */
  request(method: string, route: string, status: number, seconds: number, streamed: boolean): void {
    const labels = { method, route, status: String(status) }
    const key = labelText(labels)
    const counter = this.#requests.get(key) ?? { labels, count: 0 }
    counter.count += 1
    this.#requests.set(key, counter)
    // An event stream lasts as long as someone watches; its time says nothing.
    if (streamed) return
    const timeLabels = { method, route }
    const timeKey = labelText(timeLabels)
    const timer = this.#http.get(timeKey) ?? { labels: timeLabels, histogram: new Histogram(HTTP_BUCKETS) }
    timer.histogram.add(seconds)
    this.#http.set(timeKey, timer)
  }

  turn(turn: { result: TurnResult; seconds: number | undefined; input: number; cached: number; output: number; tools: number; toolsFailed: number }): void {
    this.#turns.set(turn.result, this.#turns.get(turn.result)! + 1)
    if (turn.seconds !== undefined) this.#turnSeconds.add(turn.seconds)
    for (const kind of ['input', 'cached', 'output'] as const) this.#tokens.set(kind, this.#tokens.get(kind)! + turn[kind])
    this.#tools.set('completed', this.#tools.get('completed')! + turn.tools - turn.toolsFailed)
    this.#tools.set('failed', this.#tools.get('failed')! + turn.toolsFailed)
    this.#recent.push({ at: this.#now(), result: turn.result, seconds: turn.seconds })
    if (this.#recent.length > 20_000) this.#recent = this.#recent.slice(-10_000)
  }

  /** Turns of the last `ms`, with the middle and the slow end of their times. */
  recent(ms: number): { total: number; failed: number; p50: number | null; p95: number | null } {
    const from = this.#now() - ms
    const turns = this.#recent.filter(turn => turn.at >= from)
    const times = turns.flatMap(turn => turn.result === 'completed' && turn.seconds !== undefined ? [turn.seconds] : []).sort((a, b) => a - b)
    const at = (share: number): number | null => times.length === 0 ? null : times[Math.min(times.length - 1, Math.ceil(share * times.length) - 1)]!
    return { total: turns.length, failed: turns.filter(turn => turn.result === 'failed').length, p50: at(0.5), p95: at(0.95) }
  }

  day(): ReturnType<Metrics['recent']> {
    return this.recent(DAY_MS)
  }

  /** @returns the Prometheus text format, version 0.0.4. */
  text(gauges: Gauges, version: string): string {
    const lines: string[] = []
    const metric = (name: string, type: 'counter' | 'gauge' | 'histogram', help: string, values: Array<[Labels, number]>): void => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...values.map(([labels, value]) => `${name}${labelText(labels)} ${String(value)}`))
    }
    const histogram = (name: string, help: string, items: Iterable<{ labels: Labels; histogram: Histogram }>): void => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} histogram`)
      for (const { labels, histogram: h } of items) {
        h.bounds.forEach((bound, index) => { lines.push(`${name}_bucket${labelText({ ...labels, le: String(bound) })} ${String(h.counts[index])}`) })
        lines.push(`${name}_bucket${labelText({ ...labels, le: '+Inf' })} ${String(h.count)}`, `${name}_sum${labelText(labels)} ${String(h.sum)}`, `${name}_count${labelText(labels)} ${String(h.count)}`)
      }
    }
    const each = (values: ReadonlyMap<string, number>, label: string): Array<[Labels, number]> => [...values].map(([value, count]) => [{ [label]: value }, count])
    const memory = process.memoryUsage()
    metric('agentry_info', 'gauge', 'The running version.', [[{ version }, 1]])
    metric('agentry_up', 'gauge', 'Whether the database is open, so requests can be served.', [[{}, gauges.storeUp ? 1 : 0]])
    metric('agentry_start_time_seconds', 'gauge', 'When the service started.', [[{}, Math.floor(this.startedAt / 1000)]])
    metric('agentry_http_requests_total', 'counter', 'Requests by route and status.', [...this.#requests.values()].map(({ labels, count }) => [labels, count]))
    histogram('agentry_http_request_duration_seconds', 'Time to answer a request, without event streams.', this.#http.values())
    metric('agentry_turns_total', 'counter', 'Finished turns (one message and all the work for its answer).', each(this.#turns, 'result'))
    histogram('agentry_turn_duration_seconds', 'Time from a message to the end of its answer.', [{ labels: {}, histogram: this.#turnSeconds }])
    metric('agentry_tokens_total', 'counter', 'Tokens used; cached ones are part of the input.', each(this.#tokens, 'kind'))
    metric('agentry_tool_calls_total', 'counter', 'Tool calls of finished turns.', each(this.#tools, 'result'))
    metric('agentry_chats_running', 'gauge', 'Chats with an answer in the making.', [[{}, gauges.running]])
    metric('agentry_chats_waiting', 'gauge', 'Chats that wait for a person.', [[{}, gauges.waiting]])
    metric('agentry_log_lines_total', 'counter', 'Errors and warnings in the log.', [[{ level: 'error' }, gauges.logErrors], [{ level: 'warn' }, gauges.logWarnings]])
    metric('agentry_memory_bytes', 'gauge', 'Memory of the process.', [[{}, memory.rss]])
    if (gauges.disk !== undefined) {
      metric('agentry_disk_free_bytes', 'gauge', 'Free space where the work folders are.', [[{}, gauges.disk.free]])
      metric('agentry_disk_total_bytes', 'gauge', 'Size of that disk.', [[{}, gauges.disk.total]])
    }
    return `${lines.join('\n')}\n`
  }
}
