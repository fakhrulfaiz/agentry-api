/** The apps the agent made with `show_app` (mini apps, slides, web pages), read from the Session log. */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { itemsFromEvent } from '../items.ts'
import { SHOW_APP_TOOL, type ShowAppKind } from '../mount-show-app.ts'
import type { AppEditRow } from '../store/store.ts'

/** The latest version of one app, as returned by `GET /v1/agents/sessions/{id}/apps` and `PUT .../apps/{app_id}`. */
export interface AppEntry {
  app_id: string
  title: string
  kind: ShowAppKind
  /** Epoch seconds of the latest version. */
  updated_at: number
  /** How many times the app was shown. */
  versions: number
  html: string
  /** Whether the person's hand edit is the latest version (newer than the agent's last `show_app`). */
  edited: boolean
}

/** An app as the session log has it (the agent's latest `show_app`), with the exact time. */
export type ShownApp = Omit<AppEntry, 'edited'> & { /** Epoch milliseconds of the latest `show_app`. */ shown_ms: number }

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
export function appsFromEvents(events: readonly SessionEvent[]): ShownApp[] {
  const calls = new Map<string, Record<string, unknown>>()
  const apps = new Map<string, ShownApp>()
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
        shown_ms: event.time,
      })
    }
  }
  return [...apps.values()]
}

/**
 * The version of one app that counts: the person's edit when it is newer than the agent's last `show_app`.
 * @param shown - the app from the session log.
 * @param edit - the person's saved edit of it, if any.
 */
export function currentApp(shown: ShownApp, edit: AppEditRow | undefined): AppEntry {
  const { shown_ms: _ms, ...entry } = shown
  if (edit === undefined || edit.createdAtMs <= shown.shown_ms) return { ...entry, edited: false }
  return { ...entry, title: edit.title, kind: edit.kind, html: edit.html, updated_at: Math.floor(edit.createdAtMs / 1000), versions: shown.versions + 1, edited: true }
}

/**
 * @param shown - apps from the session log.
 * @param edits - the chat's saved edits.
 * @returns each app at its current version, in the order first shown.
 */
export function currentApps(shown: readonly ShownApp[], edits: readonly AppEditRow[]): AppEntry[] {
  const byApp = new Map(edits.map(edit => [edit.appId, edit]))
  return shown.map(app => currentApp(app, byApp.get(app.app_id)))
}
