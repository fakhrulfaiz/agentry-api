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
import { currentApp, type ShownApp } from './history/apps.ts'
import type { Store } from './store/store.ts'

export const SHOW_APP_TOOL = 'show_app'
export const READ_APP_TOOL = 'read_app'
export const SHOW_APP_TITLE_MAX = 120
export const SHOW_APP_HTML_MAX = 256 * 1024
export const SHOW_APP_KINDS = ['app', 'slides', 'page'] as const

/** How the web shows it: a small app in the chat, a slide deck, or a whole web page. */
export type ShowAppKind = typeof SHOW_APP_KINDS[number]

interface Args { title?: unknown; kind?: unknown; html?: unknown; app_id?: unknown }

/** The result the model reads and the web card keys on. */
export interface ShowAppResult { app_id: string; title: string; kind: ShowAppKind }

/** Thrown for arguments that cannot be shown; the message is what the model reads. */
export class ShowAppError extends Error {}

/** Check the arguments and return the app's id (the given one, else a new `app_<12 hex>`), title and kind. */
export function runShowApp(args: Args): ShowAppResult {
  if (typeof args.title !== 'string' || args.title.trim() === '') throw new ShowAppError('title is required: a short name for the app')
  if (args.title.length > SHOW_APP_TITLE_MAX) throw new ShowAppError(`title is too long (at most ${String(SHOW_APP_TITLE_MAX)} characters)`)
  if (typeof args.html !== 'string' || args.html.trim() === '') throw new ShowAppError('html is required: a full HTML document or a fragment')
  if (Buffer.byteLength(args.html, 'utf8') > SHOW_APP_HTML_MAX) throw new ShowAppError(`html is too large (at most ${String(SHOW_APP_HTML_MAX / 1024)} KB); make the app smaller`)
  let id: string
  if (args.app_id === undefined || args.app_id === null || args.app_id === '') id = `app_${randomBytes(6).toString('hex')}`
  else if (typeof args.app_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(args.app_id)) id = args.app_id
  else throw new ShowAppError('app_id must be the id an earlier show_app call returned')
  const kind = args.kind === undefined || args.kind === null || args.kind === '' ? 'app' : SHOW_APP_KINDS.find(known => known === args.kind)
  if (kind === undefined) throw new ShowAppError(`kind must be one of ${SHOW_APP_KINDS.join(', ')}`)
  return { app_id: id, title: args.title.trim(), kind }
}

const DESCRIPTION = [
  'Show the person a small interactive app right in the chat: a mini app, chart, calculator, small dashboard, game or visual explainer. Plain data stays a Markdown table.',
  'html: one full HTML document or a fragment with inline <style> and <script> (at most 256 KB). Embed the data in it.',
  'kind: app (default) is the small app above. page is a whole single-page website: when asked to build a website, landing page or any one-page site, call show_app with kind page, straight away, and do not write files, set up a project or use a shell (only for a multi-page site, a framework or a build step is that the right way). slides is a slide deck; use it when slides or a presentation are asked for, unless a .pptx file is asked for.',
  'For slides, html holds only <style> first and then <section class="slide"> elements, each laid out for a fixed 1920x1080 box. The app scales them and handles navigation, so write no navigation code. Put entrance animations under .slide.active.',
  'Write the HTML straight into this call. Do not first save it to a file, open it in a browser, screenshot it or test it: the person sees it live in the chat and asks for changes there. No skill or plan is needed for a mini app.',
  'It runs locked: no network requests, no storage, no popups, no forms that post. Scripts, styles and fonts load only from cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com and Google Fonts; images must be data: URLs.',
  'Theme variables you can use (light and dark are set for you): --app-bg, --app-fg, --app-muted, --app-border, --app-accent, --app-font.',
  'To change an app you showed, call again with the same app_id; the new version replaces the old one. Without app_id a new app is made.',
  'Never put secrets or personal details in it.',
  'The person can edit text of a slide or page by hand. If they did, show_app on that app_id fails until you call read_app; then change the HTML read_app returns.',
].join('\n')

const READ_APP_DESCRIPTION = 'Read the current HTML of an app shown in this chat, including text the person edited by hand. Call it before changing an app (show_app with its app_id) when the person may have edited it.'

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

/** Register `show_app` (and, when the chat's edits are known, `read_app`) on an agent scope (every session, agents and bots alike). */
export function mountShowApp(agentCtx: Context, edits?: ShowAppEdits): void {
  const run = showAppRunner()
  // The edit the agent last read, per app (epoch ms), in this agent's lifetime.
  const read = new Map<string, number>()
  /** Replacing an app: refuse while the person's edit is unread, and keep the kind the chat's log has for it (a resumed chat forgets it). */
  const replacing = async (args: Args): Promise<Args> => {
    if (edits === undefined || typeof args.app_id !== 'string' || args.app_id === '') return args
    const shown = (await edits.apps(edits.sessionId)).find(app => app.app_id === args.app_id)
    const edit = await edits.store.appEdits.get(edits.owner, edits.sessionId, args.app_id)
    // An edit older than the agent's own latest version has been built on already.
    if (edit !== undefined && read.get(args.app_id) !== edit.createdAtMs && (shown === undefined || edit.createdAtMs > shown.shown_ms)) {
      throw new ShowAppError(`The person edited this app. Call ${READ_APP_TOOL} first, then change that HTML.`)
    }
    return shown === undefined || args.kind ? args : { ...args, kind: shown.kind }
  }
  const definition = {
    name: SHOW_APP_TOOL,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short name of the app, at most 120 characters.' },
        kind: { type: 'string', enum: [...SHOW_APP_KINDS], description: 'app (default), slides or page.' },
        app_id: { type: 'string', description: 'The id returned by an earlier show_app call, to replace that app with a new version.' },
        html: { type: 'string', description: 'A full HTML document or a fragment, with inline style and script. At most 256 KB.' },
      },
      required: ['title', 'html'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args: unknown) {
      return run(await replacing((args ?? {}) as Args))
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
      const shown = (await edits.apps(edits.sessionId)).find(app => app.app_id === id)
      if (shown === undefined) throw new ShowAppError(`No app "${id}" was shown in this chat`)
      const edit = await edits.store.appEdits.get(edits.owner, edits.sessionId, id)
      const app = currentApp(shown, edit)
      read.set(id, app.edited && edit !== undefined ? edit.createdAtMs : 0)
      return { app_id: app.app_id, title: app.title, kind: app.kind, html: app.html }
    },
  } as ToolDefinition
  agentCtx.tools.register(reader)
}
