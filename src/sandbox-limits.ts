/**
 * The owner's sandbox limits in plain words, for the tools that list sandboxes and environments.
 */
import type { WireLimits } from '@agentry/sandbox/client'

export interface LimitsView {
  limits: { sandboxes: string; running: string; creates_this_hour: string }
  /** One line when a limit is reached; absent otherwise. */
  note?: string
}

const of = (u: { used: number; max: number }) => `${String(u.used)} of ${String(u.max)}`

/** Plain fields (`"2 of 3"`) and a one-line note when the sandbox count, the creates per hour or the running count is used up. */
export function limitsView(l: WireLimits): LimitsView {
  const full = (u: { used: number; max: number }) => u.used >= u.max
  let note: string | undefined
  if (full(l.sandboxes)) note = 'Sandbox limit reached: use an existing sandbox (software can be installed in it) or this server.'
  else if (full(l.creates_last_hour)) note = 'Sandbox creation limit for this hour reached: use an existing sandbox (software can be installed in it) or this server.'
  else if (full(l.running)) note = 'Running limit reached: an existing stopped sandbox works only after another one is stopped.'
  return { limits: { sandboxes: of(l.sandboxes), running: of(l.running), creates_this_hour: of(l.creates_last_hour) }, ...(note ? { note } : {}) }
}

/** The limits view, or nothing when the service is old or unreachable. */
export async function softLimits(read: (() => Promise<WireLimits | undefined>) | undefined): Promise<LimitsView | undefined> {
  if (read === undefined) return undefined
  try {
    const l = await read()
    return l === undefined ? undefined : limitsView(l)
  } catch {
    return undefined
  }
}
