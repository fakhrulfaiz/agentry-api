/** The apps the agent made with `show_app` (mini apps, slides, web pages), read from the Session log. */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { itemsFromEvent } from '../items.ts'
import { SHOW_APP_TOOL, type ShowAppKind } from '../mount-show-app.ts'

/** The latest version of one app, as returned by `GET /v1/agents/sessions/{id}/apps`. */
export interface AppEntry {
  app_id: string
  title: string
  kind: ShowAppKind
  /** Epoch seconds of the latest version. */
  updated_at: number
  /** How many times the app was shown. */
  versions: number
  html: string
}

function fields(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/**
 * @param events - the session's events, in log order.
 * @returns one entry per app, in the order first shown; only calls that succeeded count.
 */
export function appsFromEvents(events: readonly SessionEvent[]): AppEntry[] {
  const calls = new Map<string, Record<string, unknown>>()
  const apps = new Map<string, AppEntry>()
  for (const event of events) {
    if (event.type !== 'tool/call' && event.type !== 'tool/result') continue
    for (const item of itemsFromEvent(event, '')) {
      if (item.type === 'function_call' && item.name === SHOW_APP_TOOL) calls.set(item.call_id, item.arguments as Record<string, unknown>)
      if (item.type !== 'function_call_output' || item.status !== 'completed') continue
      const args = calls.get(item.call_id)
      if (args === undefined) continue
      const result = fields(item.output)
      const { app_id } = result
      if (typeof app_id !== 'string' || typeof args.html !== 'string') continue
      apps.set(app_id, {
        app_id,
        title: String(result.title ?? args.title ?? ''),
        // The result is what the tool decided (a replacement keeps the earlier kind); logs from before kinds have none.
        kind: (result.kind ?? args.kind ?? 'app') as ShowAppKind,
        updated_at: Math.floor(event.time / 1000),
        versions: (apps.get(app_id)?.versions ?? 0) + 1,
        html: args.html,
      })
    }
  }
  return [...apps.values()]
}
