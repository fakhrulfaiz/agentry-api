/**
 * `show_app`: the agent shows a small interactive page (chart, calculator, dashboard, game) right in the chat.
 * Nothing is stored: the HTML lives in the call's arguments in the item log, and the web app renders it in a locked
 * frame. Calling again with the same `app_id` replaces the earlier version. The tool only checks and echoes.
 * The arguments are also forwarded live while the model writes them (`history/tool-stream.ts`).
 */
import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { appOf, type ShownApp } from './history/apps.ts'
import { editCells, parseWorkbook, SheetError } from './sheet-workbook.ts'
import type { AppEditRow, Store } from './store/store.ts'

export const SHOW_APP_TOOL = 'show_app'
export const READ_APP_TOOL = 'read_app'
export const EDIT_APP_TOOL = 'edit_app'
export const EDIT_CELLS_TOOL = 'edit_cells'
export const SHOW_APP_TITLE_MAX = 120
export const SHOW_APP_HTML_MAX = 256 * 1024
export const SHOW_APP_KINDS = ['app', 'slides', 'page', 'doc', 'sheet'] as const

/** How the web shows it: a small app in the chat, a slide deck, a whole web page, an editable document, or a spreadsheet (a JSON workbook). */
export type ShowAppKind = typeof SHOW_APP_KINDS[number]

interface Args { title?: unknown; kind?: unknown; html?: unknown; app_id?: unknown }

/** The result the model reads and the web card keys on. */
export interface ShowAppResult { app_id: string; title: string; kind: ShowAppKind }

/** Thrown for arguments that cannot be shown; the message is what the model reads. */
export class ShowAppError extends Error {}

/** Check the arguments and return the app's id (the given one, else a new `app_<12 hex>`), title and kind. */
export function runShowApp(args: Args): ShowAppResult {
  if (typeof args.title !== 'string' || args.title.trim() === '') throw new ShowAppError('title is required: a short name')
  if (args.title.length > SHOW_APP_TITLE_MAX) throw new ShowAppError(`title is too long (at most ${String(SHOW_APP_TITLE_MAX)} characters)`)
  if (typeof args.html !== 'string' || args.html.trim() === '') throw new ShowAppError('html is required: a full HTML document or a fragment')
  if (Buffer.byteLength(args.html, 'utf8') > SHOW_APP_HTML_MAX) throw new ShowAppError(`html is too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB); make the app smaller`)
  let id: string
  if (args.app_id === undefined || args.app_id === null || args.app_id === '') id = `app_${randomBytes(6).toString('hex')}`
  else if (typeof args.app_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(args.app_id)) id = args.app_id
  else throw new ShowAppError('app_id must be the id an earlier show_app call returned')
  const kind = args.kind === undefined || args.kind === null || args.kind === '' ? 'app' : SHOW_APP_KINDS.find(known => known === args.kind)
  if (kind === undefined) throw new ShowAppError(`kind must be one of ${SHOW_APP_KINDS.join(', ')}`)
  if (kind === 'sheet') checkSheet(args.html)
  return { app_id: id, title: args.title.trim(), kind }
}

/** A sheet's `html` must be a valid JSON workbook; `SheetError` is a `ShowAppError` so the model reads it. */
function checkSheet(html: string): void {
  try { parseWorkbook(html) } catch (error) { throw error instanceof SheetError ? new ShowAppError(error.message) : error }
}

const DESCRIPTION = [
  'Show the person a small interactive app in the chat: a mini app, chart, calculator, game or explainer. Plain data stays a Markdown table.',
  'html: a full HTML document or fragment with inline <style> and <script> (at most 256 KB), data embedded.',
  'kind: app (default). page is a one-page website: for a website or landing page call this with kind page at once, no files or shell. slides is a deck (unless a .pptx is asked for). doc is a document (report, essay, notes, proposal) the person edits: body HTML only (h1-h4, p, ul, ol, blockquote, pre, table, a, strong, em). sheet is a spreadsheet: html is JSON {"sheets":[{"name":"Sheet1","cells":{"A1":"Item","B2":3.5,"B3":"=SUM(B2:B2)"},"bold":["A1:B1"]}]}, cells by A1 ref (text, number, boolean or =formula), at most 5 sheets, 2000 rows, columns A-AZ. Optional per sheet "charts":[{"type":"bar|line|area|pie","title":"T","range":"A1:B3"}] (range: row 1 series names, column 1 labels).',
  'For slides, html is <style> first, then <section class="slide"> elements laid out for a fixed 1920x1080 box; the app scales them and handles navigation, so write none. Put entrance animations under .slide.active.',
  'Write the HTML straight into this call: the person sees it live.',
  'It runs locked: no network, storage or popups. Scripts, styles and fonts load only from cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com and Google Fonts; images must be data: URLs.',
  'Theme variables: --app-bg, --app-fg, --app-muted, --app-border, --app-accent, --app-font.',
  'To change an app you showed, call again with the same app_id (it replaces the old version); for a small change use edit_app. No secrets.',
  'If the person edited it by hand, this fails until you call read_app.',
].join('\n')

const READ_APP_DESCRIPTION = 'Read an app\'s current HTML, with the person\'s hand edits. Call it before changing an app they may have edited.'
const EDIT_CELLS_DESCRIPTION = 'Set or clear cells of a sheet (null clears) and/or replace its charts; one is required. You see formulas, not results. Prefer it to show_app.'
const EDIT_APP_DESCRIPTION = 'Replace the exact text find with replace in an app\'s current HTML (error if find is missing, or repeated without replace_all). Prefer it to show_app for a small change.'

/** What the tools need to know about the person's edits: the store, the chat, and the apps its log holds. */
export interface ShowAppEdits {
  store: Pick<Store, 'appEdits'>
  owner: OwnerId
  sessionId: string
  /** The apps of the chat as its log has them. */
  apps: (sessionId: string) => Promise<ShownApp[]>
}

/** `runShowApp` for one session: a replacement that names no kind keeps the app's earlier one (kept in memory). */
export function showAppRunner(): (args: Args) => ShowAppResult {
  const kinds = new Map<string, ShowAppKind>()
  return (args) => {
    const known = typeof args.app_id === 'string' ? kinds.get(args.app_id) : undefined
    const result = runShowApp(known === undefined || args.kind ? args : { ...args, kind: known })
    kinds.set(result.app_id, result.kind)
    return result
  }
}

const NOTE_MAX_APPS = 5
const NOTE_ORDER = 150
const refreshers = new Map<string, () => Promise<void>>()

/**
 * The gateway stored or saved a hand-made app: tell that chat's live agent so its next turn knows of it.
 * @param sessionId - the chat.
 */
export async function refreshCanvasNote(sessionId: string): Promise<void> {
  await refreshers.get(sessionId)?.()
}

/** The note the model reads each turn (not part of the permanent prompt), or `''` when nothing needs saying. */
export function canvasNote(apps: readonly Pick<AppEditRow, 'appId' | 'title' | 'kind'>[]): string {
  if (apps.length === 0) return ''
  const lines = apps.slice(0, NOTE_MAX_APPS).map(app => `- "${app.title}" (app_id ${app.appId}, kind ${app.kind})`)
  return [
    'This chat has an open canvas item the person made or edited by hand and you have not read:',
    ...lines,
    `"This document", "this page" or "it" means this one. Call ${READ_APP_TOOL} first. Then change a passage with ${EDIT_APP_TOOL}, or rewrite it with ${SHOW_APP_TOOL} and this app_id. Never create files for it.`,
    ...(apps.some(app => app.kind === 'sheet') ? [`For a sheet, change cells with ${EDIT_CELLS_TOOL}.`] : []),
  ].join('\n')
}

/** Register `show_app` (and, when the chat's edits are known, `read_app`) on an agent scope (every session, agents and bots alike). */
export function mountShowApp(agentCtx: Context, edits?: ShowAppEdits): void {
  const run = showAppRunner()
  // The edit the agent last read, per app (epoch ms), in this agent's lifetime.
  const read = new Map<string, number>()
  // The edit (epoch ms) the agent has seen or built on, per app: what the per-turn note leaves out.
  const covered = new Map<string, number>()
  let note = ''
  /** Hand edits the agent has not seen: apps with no log line, or edited after the agent's last version, newest first. */
  const refresh = async (): Promise<void> => {
    if (edits === undefined) return
    const rows = await edits.store.appEdits.list(edits.owner, edits.sessionId)
    // Most chats have no hand edits: leave the log unread for them.
    const shown = rows.length === 0 ? [] : await edits.apps(edits.sessionId)
    const known = new Map(shown.map(app => [app.app_id, app.shown_ms]))
    note = canvasNote(rows
      .filter(row => row.createdAtMs > Math.max(known.get(row.appId) ?? 0, covered.get(row.appId) ?? 0))
      .sort((a, b) => b.createdAtMs - a.createdAtMs))
  }
  if (edits !== undefined) {
    const withPrompt = agentCtx as unknown as { get?: (name: string, strict?: boolean) => unknown; effect?: (fn: () => () => void) => void; systemPrompt?: Context['systemPrompt'] }
    if (withPrompt.get?.('systemPrompt', false) !== undefined && typeof withPrompt.systemPrompt?.context === 'function') {
      withPrompt.systemPrompt!.context({ name: 'agentry:canvas-apps', order: NOTE_ORDER, text: () => note, required: true })
    }
    const sessionId = edits.sessionId
    refreshers.set(sessionId, refresh)
    withPrompt.effect?.call(agentCtx, () => () => { if (refreshers.get(sessionId) === refresh) refreshers.delete(sessionId) })
    void refresh().catch(() => undefined)
  }
  /** Replacing an app: refuse while the person's edit is unread, and keep the kind the chat's log has for it (a resumed chat forgets it). */
  const replacing = async (args: Args): Promise<Args> => {
    if (edits === undefined || typeof args.app_id !== 'string' || args.app_id === '') return args
    const { shown, edit } = await lookup(args.app_id)
    guard(args.app_id, shown, edit)
    const kind = shown?.kind ?? edit?.kind
    return kind === undefined || args.kind ? args : { ...args, kind }
  }
  const lookup = async (id: string) => {
    const shown = (await edits!.apps(edits!.sessionId)).find(app => app.app_id === id)
    return { shown, edit: await edits!.store.appEdits.get(edits!.owner, edits!.sessionId, id) }
  }
  /** An edit older than the agent's own latest version has been built on already. */
  const guard = (id: string, shown: ShownApp | undefined, edit: AppEditRow | undefined): void => {
    if (edit !== undefined && read.get(id) !== edit.createdAtMs && (shown === undefined || edit.createdAtMs > shown.shown_ms)) {
      throw new ShowAppError(`The person edited this app. Call ${READ_APP_TOOL} first, then change that HTML.`)
    }
  }
  const definition = {
    name: SHOW_APP_TOOL,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name of the app, at most 120 characters.' },
        kind: { type: 'string', enum: [...SHOW_APP_KINDS], description: 'app (default), slides, page, doc or sheet.' },
        app_id: { type: 'string', description: 'Id from an earlier show_app call, to replace that app.' },
        html: { type: 'string', description: 'Full HTML or a fragment (or a sheet\'s JSON). At most 256 KB.' },
      },
      required: ['title', 'html'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const result = run(await replacing((args ?? {}) as Args))
      covered.set(result.app_id, Date.now())
      note = ''
      void refresh().catch(() => undefined)
      return result
    },
  } as ToolDefinition
  agentCtx.tools.register(definition)
  if (edits === undefined) return
  const reader = {
    name: READ_APP_TOOL,
    description: READ_APP_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: { app_id: { type: 'string', description: 'The id show_app returned.' } },
      required: ['app_id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const id = (args as { app_id?: unknown } | undefined)?.app_id
      if (typeof id !== 'string' || id === '') throw new ShowAppError('app_id is required: the id show_app returned')
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      read.set(id, app.edited && edit !== undefined ? edit.createdAtMs : 0)
      covered.set(id, Date.now())
      void refresh().catch(() => undefined)
      return { app_id: app.app_id, title: app.title, kind: app.kind, html: app.html }
    },
  } as ToolDefinition
  agentCtx.tools.register(reader)
  const editor = {
    name: EDIT_APP_TOOL,
    description: EDIT_APP_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: 'The id show_app returned.' },
        find: { type: 'string', description: 'The exact text to replace, as read_app shows it.' },
        replace: { type: 'string', description: 'The new text (may be empty to delete).' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default: find must be unique).' },
      },
      required: ['app_id', 'find', 'replace'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { app_id: id, find, replace, replace_all: all } = (args ?? {}) as { app_id?: unknown; find?: unknown; replace?: unknown; replace_all?: unknown }
      if (typeof id !== 'string' || id === '') throw new ShowAppError('app_id is required: the id show_app returned')
      if (typeof find !== 'string' || find === '') throw new ShowAppError('find is required: the exact text to replace')
      if (typeof replace !== 'string') throw new ShowAppError('replace is required: the new text (may be empty)')
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      guard(id, shown, edit)
      const count = app.html.split(find).length - 1
      if (count === 0) throw new ShowAppError(`find was not found in the app's HTML. Call ${READ_APP_TOOL} and copy the text exactly.`)
      if (count > 1 && all !== true) throw new ShowAppError(`find appears ${String(count)} times; include more surrounding text to make it unique, or set replace_all`)
      const html = app.html.split(find).join(replace)
      if (html.trim() === '') throw new ShowAppError('the app would be empty')
      if (app.kind === 'sheet') checkSheet(html)
      if (Buffer.byteLength(html, 'utf8') > SHOW_APP_HTML_MAX) throw new ShowAppError(`html is too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB); make the app smaller`)
      covered.set(id, Date.now())
      void refresh().catch(() => undefined)
      return { app_id: app.app_id, title: app.title, kind: app.kind, html }
    },
  } as ToolDefinition
  agentCtx.tools.register(editor)
  const cellEditor = {
    name: EDIT_CELLS_TOOL,
    description: EDIT_CELLS_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: 'The id of a sheet app.' },
        sheet: { type: 'string', description: 'Sheet name (default: the first).' },
        cells: { type: 'object', description: 'A1 ref to value, e.g. {"B2":3.5,"C2":"=B2*2"}; null clears.' },
        charts: { type: 'array', description: 'Whole chart list [{"type","title","range":"A1:C6"}]; [] clears.' },
      },
      required: ['app_id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { app_id: id, sheet, cells, charts } = (args ?? {}) as { app_id?: unknown; sheet?: unknown; cells?: unknown; charts?: unknown }
      if (typeof id !== 'string' || id === '') throw new ShowAppError('app_id is required: the id of a sheet')
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      if (app.kind !== 'sheet') throw new ShowAppError(`App "${id}" is not a sheet (kind ${app.kind}); use edit_app`)
      guard(id, shown, edit)
      let html: string
      try { html = JSON.stringify(editCells(parseWorkbook(app.html), sheet, cells, charts)) } catch (error) { throw error instanceof SheetError ? new ShowAppError(error.message) : error }
      if (Buffer.byteLength(html, 'utf8') > SHOW_APP_HTML_MAX) throw new ShowAppError(`the sheet would be too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB)`)
      covered.set(id, Date.now())
      void refresh().catch(() => undefined)
      return { app_id: app.app_id, title: app.title, kind: app.kind, html }
    },
  } as ToolDefinition
  agentCtx.tools.register(cellEditor)
}
