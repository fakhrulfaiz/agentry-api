/**
 * Plan windows and run usage of coding tools: what the adapters report, how windows are kept and aged, and the words
 * the parent is told. Numbers are the tool's own; a field the tool did not give stays `null`, never a guess.
 */
import type { PlanWindow, RunUsage } from './adapter.ts'

/** From this share used (or a warning status) the card and the parent's result say so. */
export const WARN_AT = 0.8

/** A window as stored: when it was seen is kept so an older sighting never replaces a newer one. */
export interface StoredWindow extends PlanWindow {
  seen_at: number
}

/** @returns the key two sightings of "the same window" share (`other` windows are told apart by label). */
export function windowKey(window: Pick<PlanWindow, 'window' | 'label'>): string {
  return window.window === 'other' ? `other:${window.label}` : window.window
}

/**
 * @param windows - windows as reported.
 * @param now - epoch seconds.
 * @returns the windows with every one whose reset time has passed shown as unknown (`used: null`, status `ok`).
 */
export function settleWindows<T extends PlanWindow>(windows: readonly T[], now: number): T[] {
  return windows.map(window => window.resets_at !== null && window.resets_at <= now ? { ...window, used: null, status: 'ok' as const } : { ...window })
}

/**
 * Merge sightings: a later (or equal) sighting of a window replaces the earlier one; other windows stay.
 * @param kept - what was stored.
 * @param seen - windows seen now.
 * @param at - epoch seconds when `seen` was observed.
 */
export function mergeWindows(kept: readonly StoredWindow[], seen: readonly PlanWindow[], at: number): StoredWindow[] {
  const byKey = new Map(kept.map(window => [windowKey(window), window]))
  for (const window of seen) {
    const earlier = byKey.get(windowKey(window))
    if (earlier === undefined || earlier.seen_at <= at) byKey.set(windowKey(window), { ...window, seen_at: at })
  }
  return [...byKey.values()]
}

/** @returns `window` without the storage-only field. */
export function plain(window: StoredWindow): PlanWindow {
  const { seen_at: _seenAt, ...rest } = window
  return rest
}

/**
 * Read one stored window; anything malformed is dropped rather than repaired.
 * @param value - a value from the settings row.
 */
export function readStoredWindow(value: unknown): StoredWindow | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const w = value as Record<string, unknown>
  const kind = w['window']
  const status = w['status']
  if (kind !== 'five_hour' && kind !== 'weekly' && kind !== 'other') return undefined
  if (status !== 'ok' && status !== 'warning' && status !== 'reached') return undefined
  if (typeof w['label'] !== 'string' || typeof w['seen_at'] !== 'number') return undefined
  const used = typeof w['used'] === 'number' && Number.isFinite(w['used']) ? Math.min(1, Math.max(0, w['used'])) : null
  const resets = typeof w['resets_at'] === 'number' && Number.isFinite(w['resets_at']) ? w['resets_at'] : null
  return { window: kind, label: w['label'], used, resets_at: resets, status, seen_at: w['seen_at'] }
}

/** @returns `true` when the window is worth a warning. */
export function isNearLimit(window: PlanWindow): boolean {
  return window.status !== 'ok' || (window.used !== null && window.used >= WARN_AT)
}

const pad = (n: number): string => String(n).padStart(2, '0')
const utc = (epoch: number): string => { const d = new Date(epoch * 1000); return `${String(d.getUTCFullYear())}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC` }

/**
 * The line the parent reads when a window is near its limit, or `undefined` when none is.
 * @param windows - the windows of the run (already settled against the clock).
 */
export function planNote(windows: readonly PlanWindow[]): string | undefined {
  const near = windows.filter(isNearLimit)
  if (near.length === 0) return undefined
  const parts = near.map((window) => {
    const share = window.used === null ? (window.status === 'reached' ? 'reached' : 'nearly reached') : `${String(Math.round(window.used * 100))}% used`
    return `${window.label} limit ${share}${window.resets_at === null ? '' : `, resets ${utc(window.resets_at)}`}`
  })
  return `Plan: ${parts.join('; ')}. Offer another signed-in coding tool for big follow-ups.`
}

/** The words for a reset time in a failure reason. */
export const resetWords = (epoch: number): string => `resets ${utc(epoch)}`

const num = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

/**
 * Usage from a Claude Code `result` frame: the per-model totals, else the main loop's counts; the tool's own cost estimate.
 * @returns `undefined` when the frame reports nothing (or only zeros, as a crashed run's result does).
 */
export function usageOfResult(frame: Record<string, unknown>): RunUsage | undefined {
  const models = typeof frame['modelUsage'] === 'object' && frame['modelUsage'] !== null ? Object.values(frame['modelUsage'] as Record<string, unknown>) : []
  let input = 0
  let output = 0
  let cached = 0
  if (models.length > 0) {
    for (const model of models) {
      const m = (typeof model === 'object' && model !== null ? model : {}) as Record<string, unknown>
      input += num(m['inputTokens'])
      output += num(m['outputTokens'])
      cached += num(m['cacheReadInputTokens'])
    }
  } else if (typeof frame['usage'] === 'object' && frame['usage'] !== null) {
    const u = frame['usage'] as Record<string, unknown>
    input = num(u['input_tokens'])
    output = num(u['output_tokens'])
    cached = num(u['cache_read_input_tokens'])
  }
  const cost = typeof frame['total_cost_usd'] === 'number' && Number.isFinite(frame['total_cost_usd']) && frame['total_cost_usd'] >= 0 ? frame['total_cost_usd'] : null
  if (input === 0 && output === 0 && cached === 0 && (cost === null || cost === 0)) return undefined
  return { input_tokens: input, output_tokens: output, cached_tokens: cached, cost_estimate_usd: cost }
}

const LABELS: Record<string, { window: PlanWindow['window']; label: string }> = {
  five_hour: { window: 'five_hour', label: '5-hour' },
  seven_day: { window: 'weekly', label: 'Weekly' },
  seven_day_opus: { window: 'other', label: 'Weekly Opus' },
  seven_day_sonnet: { window: 'other', label: 'Weekly Sonnet' },
  seven_day_overage_included: { window: 'other', label: 'Weekly (overage included)' },
  overage: { window: 'other', label: 'Extra usage' },
}

/**
 * A window from a Claude Code `rate_limit_event`. The SDK types do not say whether `utilization` is 0-1 or 0-100, so
 * a value above 1 is read as a percentage; `resetsAt` is epoch seconds (a millisecond value is converted).
 * @returns `undefined` for an event without a known window kind.
 */
export function windowOfRateLimit(info: Record<string, unknown>): PlanWindow | undefined {
  const kind = typeof info['rateLimitType'] === 'string' ? LABELS[info['rateLimitType']] : undefined
  if (kind === undefined) return undefined
  const raw = info['utilization']
  const used = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.min(1, raw > 1 ? raw / 100 : raw) : null
  const reset = info['resetsAt']
  const resets = typeof reset === 'number' && Number.isFinite(reset) && reset > 0 ? Math.round(reset > 1e11 ? reset / 1000 : reset) : null
  const status = info['status'] === 'rejected' ? 'reached' : info['status'] === 'allowed_warning' ? 'warning' : 'ok'
  return { ...kind, used, resets_at: resets, status }
}
