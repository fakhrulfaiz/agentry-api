/** The apps the agent made with `show_app` (mini apps, slides, web pages), read from the Session log. */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { itemsFromEvent } from '../items.ts'
import { EDIT_APP_TOOL, EDIT_CELLS_TOOL, SHOW_APP_TOOL, type ShowAppKind } from '../mount-show-app.ts'
import { storedDeck } from '../deck-model.ts'
import { storedDoc } from '../doc-model.ts'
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
export type ShownApp = Omit<AppEntry, 'edited'> & {
  /** Epoch milliseconds of the latest `show_app`. */
  shown_ms: number
  /** Made only by answers a rewind took back: not on the canvas, and neither are the person's edits of it. */
  taken_back?: true
}

const TOOL_KEY = '__tool'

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
      if (item.type === 'function_call' && (item.name === SHOW_APP_TOOL || item.name === EDIT_APP_TOOL || item.name === EDIT_CELLS_TOOL)) calls.set(item.call_id, { ...(item.arguments as Record<string, unknown>), [TOOL_KEY]: item.name })
      if (item.type !== 'function_call_output' || item.status !== 'completed') continue
      const call = calls.get(item.call_id)
      if (call === undefined) continue
      const result = fields(item.output)
      const { app_id } = result
      // `show_app` carries the page in its arguments; `edit_app` and `edit_cells` (a replacement of text) in its result.
      const args = call[TOOL_KEY] === EDIT_APP_TOOL || call[TOOL_KEY] === EDIT_CELLS_TOOL ? result : call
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

/** An app the person made by hand (no `show_app` line): its first and only edit row. */
function handMade(edit: AppEditRow): AppEntry {
  return { app_id: edit.appId, title: edit.title, kind: edit.kind, html: edit.html, updated_at: Math.floor(edit.createdAtMs / 1000), versions: 1, edited: true }
}

/**
 * One app at its current version, from the log's `show_app` (if any) and the person's edit (if any).
 * @returns `undefined` when neither exists.
 */
export function appOf(shown: ShownApp | undefined, edit: AppEditRow | undefined): AppEntry | undefined {
  if (shown !== undefined) return asStored(currentApp(shown, edit))
  return edit === undefined ? undefined : asStored(handMade(edit))
}

/** A document is always given out as a document: the agent's Markdown, and HTML stored before, are converted here. */
const asStored = (app: AppEntry): AppEntry => (app.kind === 'doc' ? { ...app, html: storedDoc(app.html) } : app.kind === 'deck' ? { ...app, html: storedDeck(app.html) } : app)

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
 * @returns each app at its current version, in the order first shown, then the apps made by hand.
 */
export function currentApps(shown: readonly ShownApp[], edits: readonly AppEditRow[]): AppEntry[] {
  const byApp = new Map(edits.map(edit => [edit.appId, edit]))
  const seen = new Set(shown.map(app => app.app_id))
  const live = shown.filter(app => app.taken_back !== true)
  // Apps made by hand have no log line: they follow the logged ones, oldest first.
  const made = edits.filter(edit => !seen.has(edit.appId)).sort((a, b) => a.createdAtMs - b.createdAtMs).map(handMade)
  return [...live.map(app => currentApp(app, byApp.get(app.app_id))), ...made].map(asStored)
}
