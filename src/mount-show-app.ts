/**
 * `show_app`: the agent shows a small interactive page (chart, calculator, dashboard, game) right in the chat.
 * Nothing is stored: the HTML lives in the call's arguments in the item log, and the web app renders it in a locked
 * frame. Calling again with the same `app_id` replaces the earlier version. The tool only checks and echoes.
 * The arguments are also forwarded live while the model writes them (`history/tool-stream.ts`).
 */
import { BRAIN_CALL } from './coding/agentry-tools.ts'
import { deckSlides, editDeck, isBlankDeck, parseStoredDeck } from './deck-model.ts'
import { DocError, docBlocks, editDoc, isBlankDoc, parseStoredDoc } from './doc-model.ts'
import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { OwnerId } from './auth/authenticator.ts'
import { appOf, type ShownApp } from './history/apps.ts'
import { bulkEdit } from './sheet-bulk.ts'
import { SHEET_READ_WHOLE_MAX, sheetRange, sheetSummary } from './sheet-read.ts'
import { RunError, type Runner } from './throwaway.ts'
import { storedDoc } from './doc-model.ts'
import { storedDeck } from './deck-model.ts'
import { editCells, parseWorkbook, SheetError } from './sheet-workbook.ts'
import type { AppEditRow, Store } from './store/store.ts'
import type { SheetData, SheetDataStore } from './files/sheet-data.ts'
import type { Workspace } from './mount-convert-file.ts'
import { isSheetFile, openSheetFile } from './files/sheet-file.ts'

export const SHOW_APP_TOOL = 'show_app'
export const EDIT_DOC_TOOL = 'edit_doc'
export const READ_APP_TOOL = 'read_app'
export const EDIT_APP_TOOL = 'edit_app'
export const EDIT_CELLS_TOOL = 'edit_cells'
export const RUN_SHEET_TOOL = 'run_sheet'
export const RUN_DOC_TOOL = 'run_doc'
export const RUN_PYTHON_TOOL = 'run_python'
export const CHECK_PAGE_TOOL = 'check_page'
const RUN_PYTHON_DESCRIPTION = 'Analyse a sheet with Python (pandas as pd) in an isolated container: statistics, grouping, joins, outliers. In scope: df (the first sheet) and sheets (name to DataFrame), first row as headers, formulas already calculated, and full: every row of the file when the sheet shows only the first rows of a large one, else None. Only what you print comes back. It does not change the sheet.'
const RUN_DOC_DESCRIPTION = `Change or analyse a document or deck by running JavaScript (Univer's Facade API) in an isolated container. Best for the same change in many places, or formatting; edit_doc is quicker for rewriting a few blocks. Saved only if the code finishes. Return what you want to see. Put all steps in one call.
Always in scope: replaceText(d, find, replacement) keeps the old words' style and returns the count.
A document: doc. A deck: slides (in order; each has pageElements, an object of boxes with left, top, width, height, and pageBackgroundFill {rgb}) and text(box), the box's words as a document like doc, or null.
  d.getParagraphs(); p.getText(), p.setText(s), p.findText(s), p.findAllText(s), p.getTextRange(), p.remove()
  range.getText(), range.setText(s), range.setTextStyle({bl:1, it:1, fs:14, cl:{rgb:'#c00'}, bg:{rgb:'#ff0'}})
  d.appendParagraph(s), d.insertParagraph(index, s)
where d is doc or text(box). Only these; offsets come from range.getRange().startOffset. Example, make a word red on every slide:
  for (const s of slides) for (const b of Object.values(s.pageElements)) { const d = text(b); if (d) for (const p of d.getParagraphs()) for (const r of p.findAllText('Total')) r.setTextStyle({cl:{rgb:'#c00'}}) }`
const RUN_SHEET_DESCRIPTION = `Change or analyse a sheet by running JavaScript against Univer's Facade API, in an isolated container with no network. Best for anything over many rows, conditions, or results you need calculated; edit_cells is quicker for a few cells. The sheet is saved only if the code finishes without throwing. Return (or console.log) what you want to see.
In scope: univerAPI, workbook, sheet (the active one), and await calculate() (call it before reading what a formula you just wrote comes to). Top-level await works.
  workbook.getSheetByName(n), workbook.insertSheet(n), workbook.deleteSheet(s)
  sheet.getDataRange().getValues(); sheet.getRange('A1:C9'), sheet.getRange(row0, col0, rows, cols)
  range.setValues(rows2d), .setValue(v), .setValue({f:'=SUM(B2:B9)'}), .getValue(), .getFormulas(), .clearContent()
  range.setBackground('#ff0000'), .setFontColor, .setFontWeight('bold'), .setFontStyle('italic'), .setNumberFormat('0.00'), .merge(), .sort(...)
  sheet.insertRows(at0, n), .deleteRows(at0, n), .insertColumns, .deleteColumns, .setColumnWidth(col0, px), .setFrozenRows(n)
  range.setDataValidation(univerAPI.newDataValidation().requireValueInList(['yes','no']).build()); range.createFilter()
  sheet.addConditionalFormattingRule(sheet.newConditionalFormattingRule().whenNumberGreaterThan(5).setBackground('#fcc').setRanges([range.getRange()]).build())
Charts are not in Univer; use ${EDIT_CELLS_TOOL} for those.`
/** A stored document carries its formatting, so it may be larger than the text that made it. */
export const DOC_STORED_MAX = 2 * 1024 * 1024
const DOC_ECHO_MAX = 4000
export const SHOW_APP_TITLE_MAX = 120
export const SHOW_APP_HTML_MAX = 256 * 1024
export const SHOW_APP_KINDS = ['app', 'slides', 'page', 'doc', 'sheet', 'deck'] as const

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
  'Show a small interactive app in the chat: chart, calculator, game or explainer. Plain data stays a Markdown table.',
  'html: a full HTML document or fragment with inline <style> and <script> (at most 256 KB), data embedded (a doc: Markdown).',
  'kind: app (default). page is a one-page website: for a website call this with kind page at once, no files or shell. slides is a designed deck (unless a .pptx is asked for); deck: editable slides, Markdown split by ---. doc is a document (report, essay, notes, proposal) the person edits: in Markdown. sheet is a spreadsheet: html is JSON {"sheets":[{"name":"Sheet1","cells":{"A1":"Item","B2":3.5,"B3":"=SUM(B2:B2)"},"bold":["A1:B1"]}]}, cells by A1 ref (text, number, boolean or =formula), at most 5 sheets, 2000 rows, columns A-AZ. Optional per sheet "charts":[{"type":"bar|line|area|pie","title":"T","range":"A1:B3"}] (range: row 1 series names, column 1 labels).',
  'For slides, html is <style> first, then <section class="slide"> elements laid out for a fixed 1920x1080 box; the app scales them and handles navigation, so write none. Put entrance animations under .slide.active.',
  'Write the HTML straight into this call: the person sees it live.',
  'It runs locked: no network, storage or popups. Scripts, styles and fonts load only from cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com and Google Fonts; images must be data: URLs.',
  'Theme variables: --app-bg, --app-fg, --app-muted, --app-border, --app-accent, --app-font.',
  'To change an app you showed, call again with the same app_id (it replaces the old version); for a small change use edit_app or edit_doc. No secrets.',
  'If the person edited it by hand, this fails until you call read_app.',
].join('\n')

const READ_APP_DESCRIPTION = 'Read an app before changing it, with the person\'s edits. A large sheet gives its structure only; pass range for cells. Use formulas over columns rather than reading every row.'
const EDIT_CELLS_DESCRIPTION = 'Change a sheet: cells (null clears), fill, sort, format, charts; one is required. For many rows use fill or sort, not cells. You see formulas, not results. Prefer it to show_app.'
const EDIT_DOC_DESCRIPTION = 'Change a document (by block) or a deck (by slide), using the numbers read_app gives. What you do not name keeps its formatting; prefer it to show_app.'
const EDIT_APP_DESCRIPTION = 'Replace the exact text find with replace in an app\'s current HTML (error if find is missing, or repeated without replace_all). Prefer it to show_app for a small change.'

/** What the tools need to know about the person's edits: the store, the chat, and the apps its log holds. */
export interface ShowAppEdits {
  /** Runs code in a throwaway container; absent when that is not configured, and so are `run_sheet` and `run_doc`. */
  runner?: Runner
  /** The full files behind sheets that show only their first rows. */
  data?: SheetDataStore
  /** The chat's workspace, where the agent gets its own copy of those files. */
  workspace?: Pick<Workspace, 'ensure' | 'read' | 'replace'>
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
const refreshers = new Map<string, (starting?: boolean, rewound?: boolean) => Promise<void>>()

/**
 * A hand-made app was stored or saved, or a message is about to start a turn: rebuild that chat's live note.
 * @param sessionId - the chat.
 * @param rewound - the chat went back: what the agent saw of its apps is forgotten.
 */
export async function refreshCanvasNote(sessionId: string, rewound = false): Promise<void> {
  await refreshers.get(sessionId)?.(false, rewound)
}

/** One canvas item of a chat, as the per-turn note lists it. */
export interface CanvasItem {
  appId: string
  title: string
  kind: ShowAppKind
  /** A document or spreadsheet with nothing in it. */
  blank?: boolean
  /** The person's hand edit, not yet read by the agent. */
  unread?: boolean
  /** A sheet showing only the first rows of this file. */
  full?: SheetData
  /** That file's name in the workspace, when it could be put there. */
  file?: string
}

/** A document with no text or a spreadsheet with no cells and no charts. */
export function isBlankApp(kind: ShowAppKind, html: string): boolean {
  if (kind === 'doc') return isBlankDoc(html)
  if (kind === 'deck') return isBlankDeck(html)
  if (kind !== 'sheet') return false
  try {
    const { sheets } = JSON.parse(html) as { sheets?: { cells?: object; charts?: unknown[] }[] }
    return Array.isArray(sheets) && sheets.every(sheet => Object.keys(sheet.cells ?? {}).length === 0 && (sheet.charts ?? []).length === 0)
  } catch {
    return false
  }
}

/** The note the model reads each turn (not part of the permanent prompt), or `''` when the chat has no canvas. */
export function canvasNote(items: readonly CanvasItem[]): string {
  if (items.length === 0) return ''
  const lines = items.slice(0, NOTE_MAX_APPS).map(item => {
    const state = item.blank === true ? ', blank: write it now' : item.unread === true ? `, edited by hand: call ${READ_APP_TOOL} first` : ''
    const full = item.full === undefined ? '' : `. It shows only the first rows of "${item.full.name}", which has ${String(item.full.rows)} rows: answer anything about the data with ${RUN_PYTHON_TOOL} on \`full\`, and for a chart write the small summary it prints into a new sheet and chart that${item.file === undefined ? '' : `. All of it is also in your workspace as "${item.file}", for when the person wants a file made from it (then present the result)`}`
    return `- "${item.title}" (app_id ${item.appId}, kind ${item.kind}${state})${full}`
  })
  return [
    'This chat has a canvas the person is looking at, newest first:',
    ...lines,
    `"This document", "the sheet" or "it" means the first one. Put your work in it: rewrite with ${SHOW_APP_TOOL} and its app_id, or change a passage with ${items.some(item => item.kind === 'doc' || item.kind === 'deck') ? `${EDIT_DOC_TOOL} (a document or deck) or ${EDIT_APP_TOOL} (anything else)` : EDIT_APP_TOOL}. Write straight into the call, where the person watches it appear: never draft in files or the shell, and no skill or word count is needed.`,
    ...(items.some(item => item.kind === 'sheet') ? [`For a sheet, change cells with ${EDIT_CELLS_TOOL}.`] : []),
  ].join('\n')
}

/** The longest changed page or document (characters) an edit sends back; longer ones are only saved. */
const APP_ECHO_MAX = 30_000

/** Register `show_app` (and, when the chat's edits are known, `read_app`) on an agent scope (every session, agents and bots alike). */
export function mountShowApp(agentCtx: Context, edits?: ShowAppEdits): void {
  const run = showAppRunner()
  // The edit the agent last read, per app (epoch ms), in this agent's lifetime.
  const read = new Map<string, number>()
  // Large sheets the agent has seen only in part: it may set cells, not rewrite the whole.
  const partial = new Set<string>()
  // The edit (epoch ms) the agent has seen or built on, per app: what the per-turn note leaves out.
  const covered = new Map<string, number>()
  let note = ''
  // Full files already copied into the workspace by this agent, by app and upload.
  const copies = new Map<string, Promise<string | undefined>>()
  const copyIn = (appId: string, full: SheetData): Promise<string | undefined> => {
    const { data, workspace, sessionId } = edits!
    if (data === undefined || workspace === undefined) return Promise.resolve(undefined)
    const key = `${appId}\n${full.name}\n${String(full.rows)}`
    let copy = copies.get(key)
    if (copy === undefined) {
      copy = (async () => {
        const csv = await data.csv(sessionId, appId)
        const name = full.name.replace(/[/\\\u0000-\u001f]/gu, '_').replace(/^\.+/u, '') || 'data'
        return csv === undefined ? undefined : await workspace.ensure(`${name}.csv`, csv)
      })().catch(() => { copies.delete(key); return undefined })
      copies.set(key, copy)
    }
    return copy
  }
  // What this agent showed itself: the log may not hold the call yet when the note is rebuilt.
  const own = new Map<string, CanvasItem & { at: number }>()
  /** Every canvas item of the chat, newest first. Plain mini apps are listed only while a hand edit is unread. */
  const refresh = async (starting = false, rewound = false): Promise<void> => {
    if (edits === undefined) return
    if (rewound) for (const memory of [own, read, covered, partial]) memory.clear()
    const rows = await edits.store.appEdits.list(edits.owner, edits.sessionId)
    // An agent just starting reads the log only for hand edits; a chat's next message rebuilds the note from all of it.
    if (starting && rows.length === 0) return
    const items = new Map<string, CanvasItem & { at: number }>()
    const shown = await edits.apps(edits.sessionId)
    const takenBack = new Set(shown.filter(app => app.taken_back === true).map(app => app.app_id))
    for (const app of shown.filter(app => app.taken_back !== true)) items.set(app.app_id, { appId: app.app_id, title: app.title, kind: app.kind, at: app.shown_ms, blank: isBlankApp(app.kind, app.html) })
    for (const [id, item] of own) if (item.at > (items.get(id)?.at ?? 0)) items.set(id, item)
    for (const row of rows) {
      if (takenBack.has(row.appId) || row.createdAtMs <= (items.get(row.appId)?.at ?? 0)) continue
      items.set(row.appId, { appId: row.appId, title: row.title, kind: row.kind, at: row.createdAtMs, blank: isBlankApp(row.kind, row.html), unread: row.createdAtMs > (covered.get(row.appId) ?? 0) })
    }
    for (const item of items.values()) {
      if (item.kind !== 'sheet') continue
      const full = await edits.data?.info(edits.sessionId, item.appId)
      if (full === undefined) continue
      item.full = full
      const file = await copyIn(item.appId, full)
      if (file !== undefined) item.file = file
    }
    note = canvasNote([...items.values()].filter(item => item.kind !== 'app' || item.unread === true).sort((a, b) => b.at - a.at))
  }
  if (edits !== undefined) {
    const withPrompt = agentCtx as unknown as { get?: (name: string, strict?: boolean) => unknown; effect?: (fn: () => () => void) => void; systemPrompt?: Context['systemPrompt'] }
    if (withPrompt.get?.('systemPrompt', false) !== undefined && typeof withPrompt.systemPrompt?.context === 'function') {
      withPrompt.systemPrompt!.context({ name: 'agentry:canvas-apps', order: NOTE_ORDER, text: () => note, required: true, interpolate: false })
    }
    const sessionId = edits.sessionId
    refreshers.set(sessionId, refresh)
    withPrompt.effect?.call(agentCtx, () => () => { if (refreshers.get(sessionId) === refresh) refreshers.delete(sessionId) })
    void refresh(true).catch(() => undefined)
  }
  /** Replacing an app: refuse while the person's edit is unread, and keep the kind the chat's log has for it (a resumed chat forgets it). */
  const replacing = async (args: Args): Promise<Args> => {
    if (edits === undefined || typeof args.app_id !== 'string' || args.app_id === '') return args
    const { shown, edit } = await lookup(args.app_id)
    guard(args.app_id, shown, edit)
    if (partial.has(args.app_id)) throw new ShowAppError(`You read only part of this sheet, so rewriting it would lose rows. Change it with ${EDIT_CELLS_TOOL}.`)
    const kind = shown?.kind ?? edit?.kind
    return kind === undefined || args.kind ? args : { ...args, kind }
  }
  const lookup = async (id: string) => {
    const shown = (await edits!.apps(edits!.sessionId)).find(app => app.app_id === id)
    return { shown, edit: await edits!.store.appEdits.get(edits!.owner, edits!.sessionId, id) }
  }
  /** An edit older than the agent's own latest version has been built on already. */
  const guard = (id: string, shown: ShownApp | undefined, edit: AppEditRow | undefined): void => {
    // Nothing of the person's can be lost by writing over a blank document or spreadsheet.
    if (edit !== undefined && !isBlankApp(edit.kind, edit.html) && read.get(id) !== edit.createdAtMs && (shown === undefined || edit.createdAtMs > shown.shown_ms)) {
      throw new ShowAppError(`The person edited this app. Call ${READ_APP_TOOL} first, then change that HTML.`)
    }
  }
  /**
   * Keep the changed app. A sheet or a large app is not sent back: the result limit would cut it, losing the change,
   * and it spends the model's context.
   */
  const save = async (shown: ShownApp | undefined, before: AppEditRow | undefined, app: Pick<NonNullable<ReturnType<typeof appOf>>, 'app_id' | 'title' | 'kind'>, html: string): Promise<Record<string, unknown>> => {
    const createdAtMs = Math.max(Date.now(), (shown?.shown_ms ?? 0) + 1, (before?.createdAtMs ?? 0) + 1)
    await edits!.store.appEdits.put({ owner: edits!.owner, sessionId: edits!.sessionId, appId: app.app_id, title: app.title, kind: app.kind, html, createdAtMs })
    read.set(app.app_id, createdAtMs)
    covered.set(app.app_id, createdAtMs)
    void refresh().catch(() => undefined)
    const head = { app_id: app.app_id, title: app.title, kind: app.kind }
    return app.kind !== 'sheet' && app.kind !== 'doc' && app.kind !== 'deck' && html.length <= APP_ECHO_MAX ? { ...head, html } : { ...head, saved: true }
  }
  const definition = {
    name: SHOW_APP_TOOL,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name of the app, at most 120 characters.' },
        kind: { type: 'string', enum: [...SHOW_APP_KINDS], description: 'app (default), slides, page, doc, sheet or deck.' },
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
    async execute(args: unknown, exec?: { callId?: unknown }) {
      const result = run(await replacing((args ?? {}) as Args))
      // The log has no line of a call by an agent brain, so its app is kept as a saved one: the chat, the canvas and Publish read it there.
      if (edits !== undefined && String(exec?.callId ?? '').startsWith(BRAIN_CALL)) {
        const { shown, edit } = await lookup(result.app_id)
        const given = (args as { html: string }).html
        const html = result.kind === 'doc' ? storedDoc(given) : result.kind === 'deck' ? storedDeck(given) : given
        await save(shown, edit, { app_id: result.app_id, title: String(result.title), kind: result.kind }, html)
      }
      partial.delete(result.app_id)
      covered.set(result.app_id, Date.now())
      own.set(result.app_id, { appId: result.app_id, title: String(result.title), kind: result.kind, at: Date.now() })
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
      properties: {
        app_id: { type: 'string', description: 'The id show_app returned.' },
        sheet: { type: 'string', description: 'With range: the sheet (default the first).' },
        range: { type: 'string', description: 'Sheets only: the cells to read, e.g. "A1:G50".' },
      },
      required: ['app_id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { app_id: id, sheet, range } = (args ?? {}) as { app_id?: unknown; sheet?: unknown; range?: unknown }
      if (typeof id !== 'string' || id === '') throw new ShowAppError('app_id is required: the id show_app returned')
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      read.set(id, app.edited && edit !== undefined ? edit.createdAtMs : 0)
      covered.set(id, Date.now())
      void refresh().catch(() => undefined)
      const head = { app_id: app.app_id, title: app.title, kind: app.kind }
      if (app.kind === 'sheet' && typeof range === 'string' && range !== '') {
        if (app.html.length > SHEET_READ_WHOLE_MAX) partial.add(id)
        try {
          return { ...head, ...sheetRange(app.html, range, typeof sheet === 'string' ? sheet : undefined) }
        } catch (error: unknown) {
          throw new ShowAppError(error instanceof Error ? error.message : 'That range could not be read')
        }
      }
      if (app.kind === 'sheet' && app.html.length > SHEET_READ_WHOLE_MAX) {
        partial.add(id)
        return { ...head, sheets: sheetSummary(app.html), note: `Structure only. Read cells with range; change them with ${EDIT_CELLS_TOOL}.` }
      }
      partial.delete(id)
      if (app.kind === 'doc') return { ...head, blocks: docBlocks(parseStoredDoc(app.html)) }
      if (app.kind === 'deck') return { ...head, slides: deckSlides(parseStoredDeck(app.html)) }
      return { ...head, html: app.html }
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
      if (app.kind === 'doc' || app.kind === 'deck') throw new ShowAppError(`App "${id}" is a ${app.kind === 'doc' ? 'document' : 'deck'}; change it with ${EDIT_DOC_TOOL}`)
      guard(id, shown, edit)
      const count = app.html.split(find).length - 1
      if (count === 0) throw new ShowAppError(`find was not found in the app's HTML. Call ${READ_APP_TOOL} and copy the text exactly.`)
      if (count > 1 && all !== true) throw new ShowAppError(`find appears ${String(count)} times; include more surrounding text to make it unique, or set replace_all`)
      const html = app.html.split(find).join(replace)
      if (html.trim() === '') throw new ShowAppError('the app would be empty')
      if (app.kind === 'sheet') checkSheet(html)
      if (Buffer.byteLength(html, 'utf8') > SHOW_APP_HTML_MAX) throw new ShowAppError(`html is too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB); make the app smaller`)
      return await save(shown, edit, app, html)
    },
  } as ToolDefinition
  agentCtx.tools.register(editor)
  const docEditor = {
    name: EDIT_DOC_TOOL,
    description: EDIT_DOC_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: 'A doc or deck id.' },
        ops: { type: 'array', description: 'Numbers are as read_app gave them, for every op of the call: [{"op":"replace","from":3,"to":4,"markdown":"..."},{"op":"insert","after":7,"markdown":"..."},{"op":"delete","from":9}]' },
      },
      required: ['app_id', 'ops'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { app_id: id, ops } = (args ?? {}) as { app_id?: unknown; ops?: unknown }
      if (typeof id !== 'string' || id === '') throw new ShowAppError('app_id is required: the id of a document')
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      if (app.kind !== 'doc' && app.kind !== 'deck') throw new ShowAppError(`App "${id}" is not a document (kind ${app.kind}); use ${app.kind === 'sheet' ? EDIT_CELLS_TOOL : EDIT_APP_TOOL}`)
      guard(id, shown, edit)
      if (!read.has(id)) throw new ShowAppError(`Call ${READ_APP_TOOL} first: ${EDIT_DOC_TOOL} works by the block numbers it gives.`)
      let html: string
      let blocks: string
      try {
        if (app.kind === 'deck') {
          const next = editDeck(parseStoredDeck(app.html), ops)
          html = JSON.stringify(next); blocks = deckSlides(next)
        } else {
          const next = editDoc(parseStoredDoc(app.html), ops)
          html = JSON.stringify(next); blocks = docBlocks(next)
        }
      } catch (error) { throw error instanceof DocError ? new ShowAppError(error.message) : error }
      if (Buffer.byteLength(html, 'utf8') > DOC_STORED_MAX) throw new ShowAppError('the document would be too large')
      const result = await save(shown, edit, app, html)
      // The numbers have moved: give them again while that is cheap, else the next edit reads first.
      if (blocks.length <= DOC_ECHO_MAX) return { ...result, blocks }
      read.delete(id)
      return { ...result, note: `Block numbers changed; call ${READ_APP_TOOL} before the next ${EDIT_DOC_TOOL}.` }
    },
  } as ToolDefinition
  agentCtx.tools.register(docEditor)
  /** A `.csv` or `.xlsx` of the workspace, opened for one edit: `save` refuses if the file changed meanwhile. */
  const openFile = async (path: unknown) => {
    const workspace = edits.workspace
    if (workspace === undefined) throw new ShowAppError('This chat has no workspace to open a file from')
    if (typeof path !== 'string' || !isSheetFile(path)) throw new ShowAppError('path must be a .csv or .xlsx file in the workspace')
    const read = () => workspace.read(path).catch((error: unknown) => { throw new ShowAppError(`"${path}" could not be read: ${(error as Error).message}`) })
    const bytes = await read()
    const opened = await openSheetFile(path, bytes).catch((error: unknown) => { throw error instanceof SheetError ? new ShowAppError(error.message) : error })
    return {
      json: opened.json,
      async save(json: string) {
        const next = await opened.write(json).catch((error: unknown) => { throw error instanceof SheetError ? new ShowAppError(error.message) : error })
        if (!Buffer.from(await read()).equals(bytes)) throw new ShowAppError(`"${path}" was changed by someone else while you were editing it, so nothing was saved. Look at it again, then redo the edit.`)
        await workspace.replace(path, next)
        return { path, saved: true }
      },
    }
  }
  const cellEditor = {
    name: EDIT_CELLS_TOOL,
    description: EDIT_CELLS_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: 'The id of a sheet app. Give this or path.' },
        path: { type: 'string', description: 'A .csv or .xlsx in the workspace (up to 2000 rows), edited in place. Give this or app_id.' },
        sheet: { type: 'string', description: 'Sheet name (default: the first).' },
        cells: { type: 'object', description: 'A1 ref to value, e.g. {"B2":3.5,"C2":"=B2*2"}; null clears.' },
        fill: { type: 'array', description: 'One formula or value over a range: [{"range":"H2:H551","formula":"=C2*D2"}], the formula written for the first cell; or {"range","value"}.' },
        sort: { type: 'object', description: 'Sort rows: {"range":"A2:G551","by":"C","descending":true}. Leave the header out of the range.' },
        format: { type: 'object', description: 'Any of: style [{"range":"A1:B2","bg":"#ff0","color","italic","underline","strike","wrap","size","align","valign","numFmt":"0.00","border":"#000"}], bold/merge ["A1:C1"], conditional [{"range","when":">|<|>=|<=|=|!=|between|contains","value":5,"bg"}], validation (dropdown) [{"range","list":["yes","no"]}], filter "A1:C9", notes/links {"A2":"text or url"}, col_widths {"A":220}, row_heights {"2":40}, hide_rows [4], hide_cols ["D"], frozen_rows, frozen_cols. null removes.' },
        charts: { type: 'array', description: 'Whole chart list [{"type","title","range":"A1:C6"}]; [] clears.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { app_id: id, path, sheet, cells, charts, fill, sort, format } = (args ?? {}) as { app_id?: unknown; path?: unknown; sheet?: unknown; cells?: unknown; charts?: unknown; fill?: unknown; sort?: unknown; format?: unknown }
      const edited = (json: string): string => {
        try {
          const bulk = fill !== undefined || sort !== undefined || format !== undefined
          let workbook = parseWorkbook(json)
          if (!bulk || cells !== undefined || charts !== undefined) workbook = editCells(workbook, sheet, cells, charts)
          if (bulk) workbook = bulkEdit(workbook, sheet, { fill, sort, format })
          return JSON.stringify(workbook)
        } catch (error) { throw error instanceof SheetError ? new ShowAppError(error.message) : error }
      }
      if (path !== undefined) {
        const file = await openFile(path)
        return await file.save(edited(file.json))
      }
      if (typeof id !== 'string' || id === '') throw new ShowAppError('app_id is required: the id of a sheet')
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      if (app.kind !== 'sheet') throw new ShowAppError(`App "${id}" is not a sheet (kind ${app.kind}); use edit_app`)
      guard(id, shown, edit)
      const html = edited(app.html)
      if (Buffer.byteLength(html, 'utf8') > SHOW_APP_HTML_MAX) throw new ShowAppError(`the sheet would be too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB)`)
      return await save(shown, edit, app, html)
    },
  } as ToolDefinition
  agentCtx.tools.register(cellEditor)
  const runner = edits.runner
  if (runner === undefined) return
  /** One of the run tools: the same lookup, guard, check and save, for the kinds it takes. */
  const runTool = (name: string, description: string, kinds: readonly ShowAppKind[], what: string): ToolDefinition => ({
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: `The id of ${what}.${kinds.includes('sheet') ? ' Give this or path.' : ''}` },
        ...(kinds.includes('sheet') ? { path: { type: 'string', description: 'A .csv or .xlsx in the workspace (up to 2000 rows), changed in place. Give this or app_id.' } } : {}),
        code: { type: 'string', description: 'JavaScript, the body of an async function.' },
      },
      required: kinds.includes('sheet') ? ['code'] : ['app_id', 'code'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { app_id: id, path, code } = (args ?? {}) as { app_id?: unknown; path?: unknown; code?: unknown }
      if (typeof code !== 'string' || code.trim() === '') throw new ShowAppError('code is required: JavaScript to run')
      if (path !== undefined && kinds.includes('sheet')) {
        const file = await openFile(path)
        try {
          const out = await runner.univer('sheet', file.json, code)
          const json = JSON.stringify(parseWorkbook(JSON.stringify(out.content)))
          const output = { ...(out.result === null ? {} : { returned: out.result }), ...(out.logs.length > 0 ? { logs: out.logs } : {}) }
          if (json === JSON.stringify(parseWorkbook(file.json))) return { path, unchanged: true, ...output }
          return { ...await file.save(json), ...output }
        } catch (error) { throw error instanceof SheetError || error instanceof RunError ? new ShowAppError(error.message) : error }
      }
      if (typeof id !== 'string' || id === '') throw new ShowAppError(`app_id is required: the id of ${what}`)
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      if (!kinds.includes(app.kind)) throw new ShowAppError(`App "${id}" is not ${what} (kind ${app.kind})`)
      guard(id, shown, edit)
      const kind = app.kind as 'sheet' | 'doc' | 'deck'
      const stored = (value: string): string => kind === 'sheet' ? JSON.stringify(parseWorkbook(value)) : kind === 'doc' ? storedDoc(value) : storedDeck(value)
      let html: string
      let out: Awaited<ReturnType<Runner['univer']>>
      try {
        out = await runner.univer(kind, app.html, code)
        const made = out.content as { body?: { dataStream?: unknown; pageOrder?: unknown } } | null
        if (kind === 'doc' && typeof made?.body?.dataStream !== 'string') throw new RunError('The code did not leave a document. Nothing was changed.')
        if (kind === 'deck' && !Array.isArray(made?.body?.pageOrder)) throw new RunError('The code did not leave a deck. Nothing was changed.')
        html = stored(JSON.stringify(out.content))
      } catch (error) { throw error instanceof SheetError || error instanceof RunError ? new ShowAppError(error.message) : error }
      // The run took seconds: what the person typed meanwhile is not written over.
      const now = await lookup(id)
      if ((now.edit?.createdAtMs ?? 0) !== (edit?.createdAtMs ?? 0)) throw new ShowAppError(`The person edited ${what} while the code ran, so nothing was saved. Call ${READ_APP_TOOL}, then run it again.`)
      if (Buffer.byteLength(html, 'utf8') > (kind === 'sheet' ? SHOW_APP_HTML_MAX : DOC_STORED_MAX)) throw new ShowAppError('the result would be too large')
      const output = { ...(out.result === null ? {} : { returned: out.result }), ...(out.logs.length > 0 ? { logs: out.logs } : {}) }
      // Code that only looked makes no new version. (A document gains paragraph ids by being opened.)
      const plain = (value: string): string => value.replace(/,?"paragraphId":"[^"]*"/gu, '')
      if (plain(html) === plain(stored(app.html))) return { app_id: id, unchanged: true, ...output }
      const result = await save(shown, edit, app, html)
      // edit_doc works by block numbers, which the code may have moved.
      if (kind !== 'sheet') read.delete(id)
      return { ...result, ...output }
    },
  } as ToolDefinition)
  agentCtx.tools.register(runTool(RUN_SHEET_TOOL, RUN_SHEET_DESCRIPTION, ['sheet'], 'a sheet'))
  agentCtx.tools.register(runTool(RUN_DOC_TOOL, RUN_DOC_DESCRIPTION, ['doc', 'deck'], 'a document or deck'))
  const page = runner.page?.bind(runner)
  if (page !== undefined) agentCtx.tools.register({
    name: CHECK_PAGE_TOOL,
    description: 'Open a web page, mini app or HTML slides you made in a real browser (isolated, offline) and get its script errors, broken images, sideways overflow and visible text. Use it after building something with JavaScript, or when the person says it does not work.',
    parameters: {
      type: 'object',
      properties: { app_id: { type: 'string', description: 'The id of an app of kind app, page or slides.' } },
      required: ['app_id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { app_id: id } = (args ?? {}) as { app_id?: unknown }
      if (typeof id !== 'string' || id === '') throw new ShowAppError('app_id is required: the id of a page or app')
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      if (app.kind !== 'app' && app.kind !== 'page' && app.kind !== 'slides') throw new ShowAppError(`App "${id}" is a ${app.kind}; there is no page to open`)
      try {
        return await page(app.html)
      } catch (error) { throw error instanceof RunError ? new ShowAppError(error.message) : error }
    },
  } as ToolDefinition)
  agentCtx.tools.register({
    name: RUN_PYTHON_TOOL,
    description: RUN_PYTHON_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: 'The id of a sheet.' },
        code: { type: 'string', description: 'Python code that prints its findings.' },
      },
      required: ['app_id', 'code'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      const { app_id: id, code } = (args ?? {}) as { app_id?: unknown; code?: unknown }
      if (typeof id !== 'string' || id === '') throw new ShowAppError('app_id is required: the id of a sheet')
      if (typeof code !== 'string' || code.trim() === '') throw new ShowAppError('code is required: Python to run')
      const { shown, edit } = await lookup(id)
      const app = appOf(shown, edit)
      if (app === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      if (app.kind !== 'sheet') throw new ShowAppError(`App "${id}" is not a sheet (kind ${app.kind})`)
      try {
        const out = await runner.univer('python', app.html, code, await edits.data?.csv(edits.sessionId, id))
        return { printed: String(out.result ?? '') }
      } catch (error) { throw error instanceof RunError ? new ShowAppError(error.message) : error }
    },
  } as ToolDefinition)
}
